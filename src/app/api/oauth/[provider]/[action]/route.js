import { NextResponse } from "next/server";
import { 
  getProvider, 
  generateAuthData, 
  exchangeTokens, 
  requestDeviceCode, 
  pollForToken 
} from "@/lib/oauth/providers";
import { createProviderConnection, getProviderConnectionById, updateProviderConnection } from "@/models";
import { CALLBACK_PROXIES } from "@/lib/oauth/utils/server";

const SUPPORTED_PROXY_PROVIDERS = Object.keys(CALLBACK_PROXIES).join("/");

async function saveOAuthConnection(provider, data, reconnectConnectionId) {
  if (!reconnectConnectionId) return createProviderConnection(data);
  const existing = await getProviderConnectionById(String(reconnectConnectionId));
  if (!existing || existing.provider !== provider) {
    const err = new Error("Connection to reconnect not found for this provider");
    err.code = "RECONNECT_NOT_FOUND";
    throw err;
  }
  const { name, priority, isActive, providerSpecificData, expiresAt, ...tokenFields } = data;
  const fresh = Object.fromEntries(Object.entries(tokenFields).filter(([, v]) => v != null));
  return updateProviderConnection(existing.id, {
    ...fresh,
    expiresAt,
    ...(providerSpecificData
      ? { providerSpecificData: { ...(existing.providerSpecificData || {}), ...providerSpecificData } }
      : {}),
  });
}

async function completeXaiManualCode(code, state) {
  const xaiProxy = CALLBACK_PROXIES.xai;
  const session = state ? xaiProxy.getSessionStatus(state) : null;
  if (!session) {
    throw new Error("xAI OAuth session not found; restart the login flow and paste the code again");
  }
  if (!code) throw new Error("Missing xAI authorization code");

  try {
    const tokenData = await exchangeTokens(
      "xai",
      code,
      session.redirectUri,
      session.codeVerifier,
      state
    );
    const connection = await createProviderConnection({
      provider: "xai",
      authType: "oauth",
      ...tokenData,
      expiresAt: tokenData.expiresIn
        ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString()
        : null,
      testStatus: "active",
    });
    xaiProxy.clearSession(state);
    xaiProxy.stopProxy();
    return {
      id: connection.id,
      provider: connection.provider,
      email: connection.email,
      displayName: connection.displayName,
    };
  } catch (err) {
    xaiProxy.clearSession(state);
    xaiProxy.stopProxy();
    throw err;
  }
}

/**
 * Dynamic OAuth API Route
 * Handles: authorize, exchange, device-code, poll
 */

// GET /api/oauth/[provider]/authorize - Generate auth URL
// GET /api/oauth/[provider]/device-code - Request device code (for device_code flow)
export async function GET(request, { params }) {
  try {
    const { provider, action } = await params;
    const { searchParams } = new URL(request.url);

    if (action === "authorize") {
      const redirectUri = searchParams.get("redirect_uri") || "http://localhost:8080/callback";
      // Collect provider-specific meta params (e.g. gitlab passes baseUrl, clientId, clientSecret)
      const reservedParams = new Set(["redirect_uri"]);
      const meta = {};
      searchParams.forEach((value, key) => { if (!reservedParams.has(key)) meta[key] = value; });
      const authData = await generateAuthData(provider, redirectUri, Object.keys(meta).length ? meta : undefined);
      return NextResponse.json(authData);
    }

    if (action === "start-proxy") {
      const proxy = CALLBACK_PROXIES[provider];
      if (!proxy) {
        return NextResponse.json({ error: `Proxy only supported for ${SUPPORTED_PROXY_PROVIDERS}` }, { status: 400 });
      }
      const appPortRaw = searchParams.get("app_port");
      const appPortNum = Number(appPortRaw);
      if (!appPortRaw || !Number.isInteger(appPortNum) || appPortNum < 1 || appPortNum > 65535) {
        return NextResponse.json({ error: "Invalid app_port" }, { status: 400 });
      }
      const state = searchParams.get("state");
      const codeVerifier = searchParams.get("code_verifier");
      const redirectUri = searchParams.get("redirect_uri");
      const nonce = searchParams.get("nonce");
      const clientId = searchParams.get("client_id");
      const meta = (nonce || clientId)
        ? { ...(nonce ? { nonce } : {}), ...(clientId ? { clientId } : {}) }
        : undefined;
      const result = await proxy.startProxy(appPortNum);
      let serverSide = false;
      if (result.success && state && codeVerifier && redirectUri) {
        serverSide = proxy.registerSession({ state, codeVerifier, redirectUri, meta });
      }
      return NextResponse.json({ ...result, serverSide });
    }

    if (action === "poll-status") {
      const proxy = CALLBACK_PROXIES[provider];
      if (!proxy) {
        return NextResponse.json({ error: `Poll only supported for ${SUPPORTED_PROXY_PROVIDERS}` }, { status: 400 });
      }
      const state = searchParams.get("state");
      if (!state) {
        return NextResponse.json({ error: "Missing state" }, { status: 400 });
      }
      const session = proxy.getSessionStatus(state);
      if (!session) return NextResponse.json({ status: "unknown" });
      if (session.status === "done" || session.status === "error") {
        const { codeVerifier: _cv, nonce: _n, meta: _meta, ...safeSession } = session;
        proxy.clearSession(state);
        return NextResponse.json(safeSession);
      }
      return NextResponse.json({ status: session.status });
    }

    if (action === "stop-proxy") {
      const proxy = CALLBACK_PROXIES[provider];
      if (!proxy) {
        return NextResponse.json({ error: `Proxy only supported for ${SUPPORTED_PROXY_PROVIDERS}` }, { status: 400 });
      }
      proxy.stopProxy();
      return NextResponse.json({ success: true });
    }

    if (action === "device-code") {
      const providerData = getProvider(provider);
      if (providerData.flowType !== "device_code") {
        return NextResponse.json({ error: "Provider does not support device code flow" }, { status: 400 });
      }

      const authData = await generateAuthData(provider, null);
      const startUrl = searchParams.get("start_url");
      const region = searchParams.get("region");
      const authMethod = searchParams.get("auth_method");
      const deviceOptions = provider === "kiro"
        ? {
            ...(startUrl ? { startUrl } : {}),
            ...(region ? { region } : {}),
            ...(authMethod ? { authMethod } : {}),
          }
        : undefined;
      
      // Derive PKCE usage directly from the provider registry so device-code
      // providers can never drift out of sync with the route.
      const deviceData = providerData.pkce === true
        ? await requestDeviceCode(provider, authData.codeChallenge, deviceOptions)
        : await requestDeviceCode(provider, undefined, deviceOptions);

      return NextResponse.json({
        ...deviceData,
        // Prefer the verifier the provider's requestDeviceCode generated for
        // itself (qoder rolls its own PKCE pair); fall back to the generic one.
        codeVerifier: deviceData.codeVerifier || authData.codeVerifier,
      });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.log("OAuth GET error:", error);
    return NextResponse.json({ error: error.message }, { status: error.code === "RECONNECT_NOT_FOUND" ? 404 : 500 });
  }
}

// POST /api/oauth/[provider]/exchange - Exchange code for tokens and save
// POST /api/oauth/[provider]/poll - Poll for token (device_code flow)
export async function POST(request, { params }) {
  try {
    const { provider, action } = await params;
    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid or empty request body" }, { status: 400 });
    }

    if (action === "exchange") {
      const { code, redirectUri, codeVerifier, state, meta, reconnectConnectionId } = body;

      // Detect if "code" is actually a raw JWT access token (starts with eyJ)
      if (code && code.startsWith("eyJ") && code.includes(".")) {
        const { extractCodexAccountInfo } = await import("@/lib/oauth/providers");
        const info = extractCodexAccountInfo(code);

        // Also decode JWT directly for ChatGPT website tokens which use
        // top-level account_id/plan_type instead of nested openai auth claims
        let directPayload = {};
        try {
          const b64 = code.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
          const padded = b64 + "=".repeat((4 - b64.length % 4) % 4);
          directPayload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
        } catch {}

        const accountId = info.chatgptAccountId || directPayload.account_id;
        const planType = info.chatgptPlanType || directPayload.plan_type;
        const email = info.email || directPayload.email;

        const providerSpecificData = { authMethod: "access_token" };
        if (accountId) providerSpecificData.chatgptAccountId = accountId;
        if (planType) providerSpecificData.chatgptPlanType = planType;

        const connection = await createProviderConnection({
          provider,
          authType: "access_token",
          accessToken: code,
          email: email || null,
          providerSpecificData,
          testStatus: "active",
        });

        return NextResponse.json({
          success: true,
          connection: {
            id: connection.id,
            provider: connection.provider,
            email: connection.email,
            displayName: connection.displayName,
          }
        });
      }

      // Derive PKCE requirement from the provider registry (authorization_code_pkce only).
      const providerData = getProvider(provider);
      const requiresPkce = providerData.flowType === "authorization_code_pkce";
      if (!code || !redirectUri || (!codeVerifier && requiresPkce)) {
        return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
      }

      // Exchange code for tokens (meta carries provider-specific params, e.g. gitlab clientId/baseUrl)
      const tokenData = await exchangeTokens(provider, code, redirectUri, codeVerifier, state, meta);

      // Save to database
      const expiresAt = tokenData.expiresIn
        ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString()
        : null;
      const connection = await saveOAuthConnection(provider, {
        provider,
        authType: "oauth",
        ...tokenData,
        expiresAt,
        testStatus: "active",
      }, reconnectConnectionId);

      return NextResponse.json({ 
        success: true, 
        connection: {
          id: connection.id,
          provider: connection.provider,
          email: connection.email,
          displayName: connection.displayName,
        }
      });
    }

    if (action === "poll") {
      const { deviceCode, codeVerifier, extraData, reconnectConnectionId } = body;

      if (!deviceCode) {
        return NextResponse.json({ error: "Missing device code" }, { status: 400 });
      }

      // Derive PKCE verifier requirement from the provider registry.
      // `pkce: true` uses the standard challenge/verifier pair; `pkce: "self"` (qoder)
      // rolls its own pair in requestDeviceCode and still requires codeVerifier on poll.
      const providerData = getProvider(provider);
      const needsPollVerifier = providerData.pkce === true || providerData.pkce === "self";
      if (needsPollVerifier && !codeVerifier) {
        return NextResponse.json({ error: "Missing code verifier" }, { status: 400 });
      }
      const result = await pollForToken(
        provider,
        deviceCode,
        needsPollVerifier ? codeVerifier : null,
        extraData
      );

      if (result.success) {
        // Save to database (legacy kimi-coding OAuth → dual-auth kimi)
        const providerId = provider === "kimi-coding" ? "kimi" : provider;
        const connection = await saveOAuthConnection(providerId, {
          provider: providerId,
          authType: "oauth",
          ...result.tokens,
          expiresAt: result.tokens.expiresIn
            ? new Date(Date.now() + result.tokens.expiresIn * 1000).toISOString()
            : null,
          testStatus: "active",
        }, reconnectConnectionId);

        return NextResponse.json({ 
          success: true, 
          connection: {
            id: connection.id,
            provider: connection.provider,
          }
        });
      }

      // Still pending or error - don't create connection for pending states
      const isPending = result.pending || result.error === "authorization_pending" || result.error === "slow_down";

      return NextResponse.json({
        success: false,
        error: result.error,
        errorDescription: result.errorDescription,
        pending: isPending,
        // fatal: unrecoverable (e.g. post-exchange failure) — client must stop polling and show it
        ...(result.fatal ? { fatal: true } : {}),
      });
    }

    if (action === "manual-code") {
      if (provider !== "xai") {
        return NextResponse.json({ error: "Manual code only supported for xai" }, { status: 400 });
      }
      const { code, state } = body;
      const connection = await completeXaiManualCode(String(code || "").trim(), String(state || "").trim());
      return NextResponse.json({ success: true, connection });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.log("OAuth POST error:", error);
    return NextResponse.json({ error: error.message }, { status: error.code === "RECONNECT_NOT_FOUND" ? 404 : 500 });
  }
}
