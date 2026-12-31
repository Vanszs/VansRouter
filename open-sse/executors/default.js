import { BaseExecutor } from "./base.js";
import { randomUUID } from "node:crypto";
import { PROVIDERS, PROVIDER_OAUTH } from "../config/providers.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE, applyAuth, mergeAnthropicBeta } from "../providers/shared.js";
import { OAUTH_ENDPOINTS, buildKimiHeaders, NOUS_ATTRIBUTION } from "../config/appConstants.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";
import { buildClineHeaders } from "../shared/clineAuth.js";
import { buildKiroIdentityHeaders } from "../shared/kiroIdentity.js";
import { getGeminiLongDecodeHops, withGeminiLongDecode } from "../utils/geminiLongDecode.js";
import { getCachedClaudeHeaders } from "../utils/claudeHeaderCache.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { injectReasoningContent } from "../utils/reasoningContentInjector.js";
import { stripUnsupportedParams } from "../translator/concerns/paramSupport.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { getKimchiUserAgent } from "../utils/kimchiUserAgent.js";
import { extractClaudeSessionIdFromUserId, finalizeClaudeRequest, applyClaudeRequestHeaders, isOfficialAnthropicBase, needsClaudeIdentity, ensureClaudeAccountIdentity } from "../utils/claudeCloaking.js";
import { refreshCodebuddyToken, refreshNousToken, refreshXaiToken, refreshAccessToken } from "../services/tokenRefresh/providers/index.js";

// Auth header descriptors — derived from registry transport.auth, fallback to hardcoded defaults.
const BEARER = { combined: true, header: "Authorization", scheme: "bearer" };
const XAPIKEY = { combined: true, header: "x-api-key", scheme: "raw" };
const AUTH_DESCRIPTORS = Object.fromEntries(
  Object.entries(PROVIDERS)
    .filter(([, t]) => t.auth)
    .map(([id, t]) => [id, t.auth])
);

// Provider-specific header quirks kept as small hooks (not pure auth).
const HEADER_HOOKS = {
  // CodeBuddy (CN + intl): the gateway runs a channel check per request and
  // rejects anything that does not carry the conversation/request identifiers
  // the official plugin sends. Without them upstream answers
  // 400 {"code":11128,"msg":"request illegal"} with
  // "This call failed channel verification, possibly because it was not sent
  // from an official client" — the request never reaches the model.
  // The same request WITH these headers passes channel verification and gets
  // as far as the real rate limiter (429 / 6004).
  codebuddyHeaders: (h) => {
    const requestId = randomUUID();
    h["X-Request-ID"] = requestId;
    h["X-Conversation-ID"] = randomUUID();
    h["X-Conversation-Request-ID"] = requestId;
    h["X-Conversation-Message-ID"] = requestId;
  },
  // Stable device_id from OAuth connection (CLIProxyAPI KimiTokenStorage.DeviceID)
  kimiHeaders: (h, c) => Object.assign(h, buildKimiHeaders(c?.providerSpecificData?.deviceId)),
  kimchiHeaders: (h) => { h["User-Agent"] = getKimchiUserAgent(); },

  // MiniMax Code (mcode): the placeholder x-api-key rides every request next
  // to the Bearer token, plus per-request session/timezone headers. Static
  // teammates (User-Agent, X-Mavis-Agent-Id) live in the registry transport.
  minimaxHeaders: (h) => {
    h["x-api-key"] = "sk-xxx";
    h["X-Mavis-Timezone-Offset"] = String(new Date().getTimezoneOffset() * -60);
    if (!h["X-Mavis-Session-Id"]) h["X-Mavis-Session-Id"] = randomUUID();
  },
  // Muse: x-api-version only on subscription (minted key) requests — plain
  museHeaders: (h, c) => { if (c?.accessToken && !c?.apiKey) h["x-api-version"] = "1.0.0"; },
  clineHeaders: (h, c) => Object.assign(h, buildClineHeaders(c.apiKey || c.accessToken)),
  kilocodeOrg: (h, c) => { if (c.providerSpecificData?.orgId) h["X-Kilocode-OrganizationID"] = c.providerSpecificData.orgId; },
  claudeOverlay: (h) => {
    const cached = getCachedClaudeHeaders();
    if (!cached) return;
    for (const lcKey of Object.keys(cached)) {
      const titleKey = lcKey.replace(/(^|-)([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());
      if (lcKey === "anthropic-beta") {
        const staticBetaStr = h[titleKey] || h[lcKey] || "";
        const flags = new Set(staticBetaStr.split(",").map(f => f.trim()).filter(Boolean));
        for (const f of cached[lcKey].split(",").map(f => f.trim()).filter(Boolean)) flags.add(f);
        h[titleKey] = Array.from(flags).join(",");
      }
      if (titleKey !== lcKey && h[titleKey] !== undefined) delete h[titleKey];
    }
    Object.assign(h, cached);
  },
};

// Config-driven OAuth refresh grants — derived from registry oauth.refresh.
const REFRESH_GRANTS = Object.fromEntries(
  Object.entries(PROVIDER_OAUTH)
    .filter(([, o]) => o.refresh)
    .map(([id, o]) => {
      const tokenUrl = o.tokenUrl;
      const encoding = o.refresh.encoding;
      const extraParams = o.refresh.scope ? { scope: o.refresh.scope } : {};
      return [id, {
        encoding,
        url: () => tokenUrl,
        params: (ex) => id === "gemini"
          ? { client_id: ex.config.clientId, client_secret: ex.config.clientSecret, ...extraParams }
          : { client_id: o.clientId, ...extraParams },
      }];
    })
);

const TRANSIENT_BODY_PATTERNS = [/Hosted_vllmException/i, /Server disconnected/i, /exhausted/i];
const TRANSIENT_BODY_MAX_ATTEMPTS = 5;
const TRANSIENT_BODY_DELAY_MS = 1500;

export class DefaultExecutor extends BaseExecutor {
  constructor(provider) {
    super(provider, PROVIDERS[provider] || PROVIDERS.openai);
  }

  async execute(args) {
    if (needsClaudeIdentity(this.provider, this.config.format, args.credentials)) {
      await ensureClaudeAccountIdentity(args.credentials, args.proxyOptions, args.log);
    }
    const accountCount = args.accountCount || 0;
    const maxAttempts = accountCount >= 5 ? 1 : (accountCount >= 3 ? 2 : TRANSIENT_BODY_MAX_ATTEMPTS);
    let attempt = 0;
    while (true) {
      const result = await super.execute(args);
      attempt++;
      if (this.config.format === "gemini" && result?.response?.ok) {
        const maxHops = getGeminiLongDecodeHops(this.provider, args.model, result.transformedBody?.generationConfig, args.stream);
        if (maxHops) {
          const nextHop = async (continuationToken) =>
            (await super.execute({ ...args, body: { ...args.body, continuationToken } })).response;
          return withGeminiLongDecode(result, { stream: args.stream, maxHops, nextHop, signal: args.signal, log: args.log });
        }
      }
      if (attempt >= maxAttempts) return result;
      // Streams bypass body peeking: buffering up to 8KB here delays TTFT.
      if (args.stream || !result.response?.ok || result.response.status >= 500) return result;
      const peek = await this._peekTransientBodyError(result.response);
      if (!peek.matched) {
        if (peek.replacementBody) {
          result.response = new Response(peek.replacementBody, {
            status: result.response.status,
            statusText: result.response.statusText,
            headers: result.response.headers,
          });
        }
        return result;
      }
      args.log?.warn?.("RETRY", `${this.provider.toUpperCase()} | transient body error "${peek.matched.slice(0, 60)}" — retry ${attempt}/${maxAttempts}`);
      try { await result.response.body?.cancel?.(); } catch {}
      await new Promise(r => setTimeout(r, TRANSIENT_BODY_DELAY_MS));
    }
  }

  async _peekTransientBodyError(response) {
    if (!response?.body) return { matched: null, replacementBody: null };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    let text = "";
    let matched = null;
    try {
      while (text.length < 8192) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        text += decoder.decode(value, { stream: true });
        const hit = TRANSIENT_BODY_PATTERNS.find(p => p.test(text));
        if (hit) { matched = text.slice(text.search(hit), text.search(hit) + 80); break; }
      }
    } catch {}
    reader.releaseLock();
    const upstream = response.body;
    let upstreamReader = null;
    const replacementBody = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        upstreamReader = upstream.getReader();
      },
      async pull(controller) {
        try {
          const { done, value } = await upstreamReader.read();
          if (done) { controller.close(); return; }
          controller.enqueue(value);
        } catch (e) { controller.error(e); }
      },
      cancel(reason) {
        try { upstreamReader?.cancel(reason); } catch {}
      },
    });
    return { matched, replacementBody };
  }

  // Nous Portal requires attribution tags on API-key requests. Only the
  // Nous-hosted compatible node gets them, and only when the caller did not
  // already supply a non-empty value for the same key.
  applyNousAttribution(model, body, stream, credentials) {
    if (!this.provider?.startsWith?.("openai-compatible-") || !credentials?.apiKey
      || !body || typeof body !== "object" || Array.isArray(body)
      || (body.tags != null && !Array.isArray(body.tags))) return body;

    try {
      const url = new URL(this.buildUrl(model, stream, 0, credentials));
      if (url.protocol !== "https:" || url.hostname !== NOUS_ATTRIBUTION.hostname
        || url.pathname !== NOUS_ATTRIBUTION.chatCompletionsPath) return body;
    } catch {
      return body;
    }

    let tags = Array.isArray(body.tags) ? [...body.tags] : [];
    for (const fallback of NOUS_ATTRIBUTION.tags) {
      const prefix = fallback.slice(0, fallback.indexOf("=") + 1);
      // Empty attribution values do not satisfy the upstream requirement.
      tags = tags.filter((tag) => typeof tag !== "string" || !tag.startsWith(prefix) || tag.slice(prefix.length).trim());
      if (!tags.some((tag) => typeof tag === "string" && tag.startsWith(prefix))) tags.push(fallback);
    }
    return { ...body, tags: [...new Set(tags)] };
  }

  transformRequest(model, body, stream, credentials) {
    let transformed = this.applyJsonSchemaFallback(this.applyNousAttribution(model, body, stream, credentials));

    if (transformed && typeof transformed === "object") {
      // OpenAI-compatible upstreams (NVIDIA NIM, DeepSeek) reject `stream_options` on
      // non-streaming requests with 400 "Stream options can only be defined when stream=True".
      if (stream !== true && transformed.stream_options !== undefined && transformed.stream !== true) {
        if (transformed === body) transformed = { ...transformed };
        delete transformed.stream_options;
      }
      // quirk: some openai-compatible providers reject Anthropic's client_metadata field
      const quirks = this.config?.quirks;
      if (quirks?.dropClientMetadata && transformed.client_metadata !== undefined) {
        if (transformed === body) transformed = { ...transformed };
        delete transformed.client_metadata;
      }
      const forceNonEmptyModels = quirks?.forceNonEmptyContentModels;
      const targetModel = transformed.model || model;
      if (Array.isArray(forceNonEmptyModels) && forceNonEmptyModels.includes(targetModel)) {
        if (transformed === body) transformed = { ...transformed };
        const existingKwargs =
          transformed.chat_template_kwargs &&
          typeof transformed.chat_template_kwargs === "object" &&
          !Array.isArray(transformed.chat_template_kwargs)
            ? transformed.chat_template_kwargs
            : {};
        transformed.chat_template_kwargs = {
          ...existingKwargs,
          force_nonempty_content: true,
        };
      }
      stripUnsupportedParams(this.provider, model, transformed);
      // NVIDIA NIM kimi-k2.x degenerates (loops / empty output) when max_tokens is
      // very large (>=~32k). Clamp oversized client values to a safe ceiling; smaller
      // values pass through unchanged and absent max_tokens is never injected. Mirrors
      // the contract in tests/unit/kimi-max-tokens.test.js (commit 3dd7a9e5, since
      // reverted via the registry consolidation refactor).
      //
      // CLI-derived refinement: the Kimi CLI catalog (models.dev) advertises an
      // output limit of 16384 for kimi-k2.6, so we raise its ceiling from 8192 while
      // still staying below the observed degeneration threshold (~32k). k2.7 variants
      // remain clamped at 8192 because no similarly safe published limit is available.
      if (this.provider === "nvidia") {
        if (/kimi-k2\.6/i.test(model) && typeof transformed.max_tokens === "number" && transformed.max_tokens > 16384) {
          transformed.max_tokens = 16384;
        } else if (/kimi-k2\.7/i.test(model) && typeof transformed.max_tokens === "number" && transformed.max_tokens > 8192) {
          transformed.max_tokens = 8192;
        }
      }
    }

    const withReasoning = injectReasoningContent({ provider: this.provider, model, body: transformed });
    return finalizeClaudeRequest(
      this.ensureThinkingBudget(withReasoning, model),
      this.provider,
      this.config.format,
      credentials
    );
  }

  // ClinePass / OpenRouter-style thinking models burn all of max_tokens on reasoning
  // when the budget is too small, leaving content empty (finish_reason: "length").
  // Bump max_tokens to a safe minimum only when reasoning is enabled and budget undersized.
  ensureThinkingBudget(body, model) {
    if (!body || this.provider !== "clinepass") return body;
    const caps = getCapabilitiesForModel(this.provider, model);
    if (!caps?.reasoning) return body;

    const reasoningEnabled = body.extra_body?.thinking?.type === "enabled"
      || (typeof body.reasoning_effort === "string" && body.reasoning_effort !== "none" && body.reasoning_effort !== "off")
      || body.reasoning_effort === true;
    if (!reasoningEnabled) return body;

    const MIN_TOKENS = 4096;
    const cap = typeof caps.maxOutput === "number" && caps.maxOutput > 0 ? caps.maxOutput : MIN_TOKENS;
    const target = Math.min(MIN_TOKENS, cap);
    const current = body.max_tokens ?? body.max_completion_tokens;

    if (typeof current !== "number" || current <= 0) {
      body.max_tokens = target;
    } else if (current < MIN_TOKENS && current < cap) {
      body.max_tokens = MIN_TOKENS;
    }
    return body;
  }

  // Fallback json_schema → json_object for openai-compatible providers without native Structured Output.
  applyJsonSchemaFallback(body) {
    if (!this.provider?.startsWith?.("openai-compatible-")) return body;
    const rf = body?.response_format;
    if (rf?.type !== "json_schema" || !rf.json_schema?.schema) return body;

    const schemaJson = JSON.stringify(rf.json_schema.schema, null, 2);
    const prompt = `You must respond with valid JSON that strictly follows this JSON schema:\n\`\`\`json\n${schemaJson}\n\`\`\`\nRespond ONLY with the JSON object, no other text.`;

    const messages = Array.isArray(body.messages) ? body.messages.map(m => ({ ...m })) : [];
    const sys = messages.find(m => m.role === "system");
    if (sys) {
      if (typeof sys.content === "string") sys.content = `${sys.content}\n\n${prompt}`;
      else if (Array.isArray(sys.content)) sys.content.push({ type: "text", text: `\n\n${prompt}` });
    } else {
      messages.unshift({ role: "system", content: prompt });
    }
    return { ...body, messages, response_format: { type: "json_object" } };
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    // Runtime transport (multi-endpoint providers): use the sourceFormat-matched endpoint
    const rt = credentials?.runtimeTransport;
    if (rt?.baseUrl) {
      return rt.urlSuffix ? `${rt.baseUrl}${rt.urlSuffix}` : rt.baseUrl;
    }
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      const path = resolveOpenAICompatibleApiType(this.provider, credentials) === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    // gemini-format: build :streamGenerateContent / :generateContent path
    if (this.config.format === "gemini") {
      return `${this.config.baseUrl}/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
    }
    // urlSuffix (e.g. ?beta=true) declared per-provider in registry
    if (this.config.urlSuffix) {
      return `${this.config.baseUrl}${this.config.urlSuffix}`;
    }
    const url = this.config.baseUrl;
    if (url?.includes("{accountId}") || url?.includes("{account}")) {
      const accountId = credentials?.providerSpecificData?.accountId || credentials?.providerSpecificData?.account;
      if (!accountId) throw new Error(`${this.provider} requires accountId in providerSpecificData`);
      return url.replace("{accountId}", accountId).replace("{account}", accountId);
    }
    return url;
  }

  // Fallback descriptor for providers without an explicit entry in AUTH_DESCRIPTORS.
  resolveAuthDescriptor() {
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      return { apiKey: { header: "x-api-key", scheme: "raw" }, oauth: { header: "Authorization", scheme: "bearer" }, anthropicVersion: true };
    }
    if (this.config?.format === "claude") {
      return { ...XAPIKEY, anthropicVersion: true };
    }
    return BEARER;
  }

  buildHeaders(credentials, stream = true, url, model, body = null) {
    const rt = credentials?.runtimeTransport;
    const headers = { "Content-Type": "application/json", ...(rt ? rt.headers : this.config.headers) };
    const desc = rt?.auth || AUTH_DESCRIPTORS[this.provider] || this.resolveAuthDescriptor();
    // Hooks run BEFORE auth so dynamic overlays (claude cached headers) can't clobber the token.
    const hooks = desc.hooks || desc.apiKey?.hooks || desc.oauth?.hooks || [];
    for (const hook of hooks) HEADER_HOOKS[hook]?.(headers, credentials);
    applyAuth(headers, desc, credentials);

    // The Anthropic beta flag set is pinned per provider in this repo (see
    // providers/registry/{claude,anthropic}.js). Merge whatever the client sent
    // into that pinned set so caller-side flags survive instead of being
    // dropped. The model id gates the compatible-node case: a node fronting
    // Kimi or GLM answers on its own ids and never matches, so gateways that
    // would choke on unknown beta flags are left untouched.
    const clientBeta = credentials?.rawHeaders?.["anthropic-beta"];
    if (this.provider === "anthropic" && clientBeta) {
      headers["Anthropic-Beta"] = mergeAnthropicBeta(headers["Anthropic-Beta"], clientBeta);
    } else {
      applyClaudeRequestHeaders(headers, this.provider, model, body, credentials);
    }

    // Claude OAuth: align x-claude-code-session-id with metadata.user_id.session_id if missing
    if (this.provider === "claude" && !headers["x-claude-code-session-id"]) {
      const token = credentials?.accessToken || credentials?.apiKey || "";
      if (token.includes("sk-ant-oat")) {
        const sid = extractClaudeSessionIdFromUserId(body?.metadata?.user_id);
        if (sid) headers["x-claude-code-session-id"] = sid;
      }
    }
    // Strip first-party Claude Code identity headers for non-Anthropic anthropic-compatible upstreams
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
      const isOfficialAnthropic = isOfficialAnthropicBase(baseUrl);
      if (!isOfficialAnthropic) {
        // Some third-party Anthropic-compatible gateways require Bearer auth in
        // addition to x-api-key. Send both (x-api-key already set above) so
        // gateways that read either header succeed.
        if (credentials.apiKey && !headers["Authorization"]) {
          headers["Authorization"] = `Bearer ${credentials.apiKey}`;
        }
        delete headers["anthropic-dangerous-direct-browser-access"];
        delete headers["Anthropic-Dangerous-Direct-Browser-Access"];
        delete headers["x-app"];
        delete headers["X-App"];
        // Strip claude-code-20250219 from Anthropic-Beta / anthropic-beta
        for (const betaKey of ["anthropic-beta", "Anthropic-Beta"]) {
          if (headers[betaKey]) {
            const filtered = headers[betaKey]
              .split(",")
              .map(s => s.trim())
              .filter(f => f && f !== "claude-code-20250219")
              .join(",");
            if (filtered) {
              headers[betaKey] = filtered;
            } else {
              delete headers[betaKey];
            }
          }
        }
      }
    }

    // Claude Code sends application/json even for streaming; Anthropic picks SSE
    // from the body. Keep any provider-specific Accept set above.
    if (stream && !this.config.preserveAccept && !headers["Accept"]) headers["Accept"] = "text/event-stream";
    return headers;
  }

  // Generic OAuth refresh for the common {grant_type, refresh_token, client_id[, ...]} shape.
  // grant = REFRESH_GRANTS[provider]; client creds resolved from PROVIDERS or this.config.
  refreshFromGrant(credentials, proxyOptions) {
    const grant = REFRESH_GRANTS[this.provider];
    const params = { grant_type: "refresh_token", refresh_token: credentials.refreshToken, ...grant.params(this) };
    return grant.encoding === "json"
      ? this.refreshWithJSON(grant.url(), params, proxyOptions)
      : this.refreshWithForm(grant.url(), params, proxyOptions);
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials.refreshToken) return null;

    const refreshers = {
      claude: () => this.refreshFromGrant(credentials, proxyOptions),
      codex: () => this.refreshFromGrant(credentials, proxyOptions),
      qwen: () => this.refreshWithForm(OAUTH_ENDPOINTS.qwen.token, { grant_type: "refresh_token", refresh_token: credentials.refreshToken, client_id: PROVIDERS.qwen.clientId }, proxyOptions),
      iflow: () => this.refreshIflow(credentials.refreshToken, proxyOptions),
      gemini: () => this.refreshFromGrant(credentials, proxyOptions),
      kiro: () => this.refreshKiro(credentials.refreshToken, proxyOptions),
      cline: () => this.refreshCline(credentials.refreshToken, proxyOptions),
      clinepass: () => this.refreshCline(credentials.refreshToken, proxyOptions),
      kimi: () => this.refreshKimi(credentials, proxyOptions),
      "kimi-coding": () => this.refreshKimi(credentials, proxyOptions),
      kilocode: () => this.refreshKilocode(credentials.refreshToken, proxyOptions),
      // Console device grant is JSON, declared by oauth.refresh.encoding
      "opencode-go": () => this.refreshFromGrant(credentials, proxyOptions),
      "opencode-zen": () => this.refreshFromGrant(credentials, proxyOptions),
      // CodeBuddy's access token lives ~1 year, so the pre-flight expiry check
      // never fires; without this entry a 401 could not be retried with a fresh
      // token and the connection stayed broken until re-auth. Manual token paste
      // has no refresh token, so this no-ops there (guarded above).
      "codebuddy-cn": () => refreshCodebuddyToken(credentials.refreshToken, log, "codebuddy-cn"),
      "codebuddy-intl": () => refreshCodebuddyToken(credentials.refreshToken, log, "codebuddy-intl"),
      nous: () => refreshNousToken(credentials.refreshToken, log),
      xai: () => refreshXaiToken(credentials.refreshToken, log),
      gitlab: () => refreshAccessToken("gitlab", credentials.refreshToken, credentials, log)
    };

    const refresher = refreshers[this.provider];
    if (!refresher) return null;

    try {
      const result = await refresher();
      if (result) log?.info?.("TOKEN", `${this.provider} refreshed`);
      return result;
    } catch (error) {
      log?.error?.("TOKEN", `${this.provider} refresh error: ${error.message}`);
      return null;
    }
  }

  async refreshWithJSON(url, body, proxyOptions = null) {
    const response = await proxyAwareFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(body)
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || body.refresh_token, expiresIn: tokens.expires_in };
  }

  async refreshWithForm(url, params, proxyOptions = null) {
    const response = await proxyAwareFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
      body: new URLSearchParams(params)
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || params.refresh_token, expiresIn: tokens.expires_in };
  }

  async refreshIflow(refreshToken, proxyOptions = null) {
    const basicAuth = btoa(`${PROVIDERS.iflow.clientId}:${PROVIDERS.iflow.clientSecret}`);
    const response = await proxyAwareFetch(OAUTH_ENDPOINTS.iflow.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json", "Authorization": `Basic ${basicAuth}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: PROVIDERS.iflow.clientId, client_secret: PROVIDERS.iflow.clientSecret })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
  }

  async refreshKiro(refreshToken, proxyOptions = null) {
    const response = await proxyAwareFetch(PROVIDERS.kiro.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json", ...buildKiroIdentityHeaders({ refreshToken }) },
      body: JSON.stringify({ refreshToken })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken || refreshToken, expiresIn: tokens.expiresIn };
  }

  async refreshCline(refreshToken, proxyOptions = null) {
    const response = await proxyAwareFetch(PROVIDERS.cline.refreshUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ refreshToken, grantType: "refresh_token", clientType: "extension" })
    }, proxyOptions);
    if (!response.ok) return null;
    const payload = await response.json();
    const data = payload?.data || payload;
    const expiresAtIso = data?.expiresAt;
    const expiresIn = expiresAtIso ? Math.max(1, Math.floor((new Date(expiresAtIso).getTime() - Date.now()) / 1000)) : undefined;
    let accessToken = data?.accessToken;
    if (accessToken && !accessToken.startsWith("workos:")) {
      accessToken = `workos:${accessToken}`;
    }
    return { accessToken, refreshToken: data?.refreshToken || refreshToken, expiresIn };
  }

  // CLIProxyAPI DeviceFlowClient.RefreshToken — form body + X-Msh-* headers + stable device_id
  async refreshKimi(credentials, proxyOptions = null) {
    const refreshToken = credentials.refreshToken;
    const cfg = PROVIDERS.kimi || PROVIDERS["kimi-coding"];
    if (!cfg?.refreshUrl || !cfg?.clientId) return null;
    const kimiHeaders = buildKimiHeaders(credentials?.providerSpecificData?.deviceId);
    const response = await proxyAwareFetch(cfg.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        ...kimiHeaders
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: cfg.clientId })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
  }

  async refreshKilocode(refreshToken, proxyOptions = null) {
    // Kilocode uses device code flow, no refresh token support
    return null;
  }
}

export default DefaultExecutor;
