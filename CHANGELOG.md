# v0.94.0 (2026-12-31)

Syncs upstream `decolua/9router` `v0.6.3..v0.6.5` changes across five waves (22 commits adopted/hybridized), adds encrypted SQLite-backed thinking replay (`SCHEMA_VERSION` `9 -> 10`), upgrades Antigravity OAuth to PKCE `S256` with account binding and eligibility checks, introduces unified provider catalog sync/caching with CodeBuddy live metadata, updates provider catalogs/pricing/capabilities and security dependencies (`next@16.5.3`, `node-forge@^1.4.5`, `undici@^7.30.5`, `semver` overrides), and resolves five P1 security and correctness findings discovered during pre-release audit.

## Security & Auth

- **Encrypted `thinkingCache` & log redaction** (`src/lib/db/repos/thinkingRepo.js`, `open-sse/utils/requestLogger.js`, `src/lib/db/repos/requestDetailsRepo.js`, `open-sse/utils/streamHelpers.js`): encrypts persisted thinking replay blobs with AES-256-GCM and AAD `${key}:${expiresAt}` using an installation-local `0o600` key file outside SQLite; redacts private reasoning/signature fields and `__thought__` IDs in JSON logs, SSE chunk logs, error logs, and `truncateField` previews; removes raw SSE snippet echoing from parse-failure warnings.
- **Antigravity OAuth PKCE & account binding** (`src/lib/oauth/providers/antigravity.js`, `open-sse/providers/registry/antigravity.js`, `src/lib/db/repos/connectionsRepo.js`, `src/shared/components/OAuthModal.js`): adds `authorization_code_pkce` (`S256`), `aicode` scope, `v2/userinfo` lookup with `verified_email` and numeric ID checks, single-use `pendingLogins`, `redirect: "error"`, eligibility/project onboarding, and SHA-256 `antigravityAccountBinding` enforcement on reconnect (allowing initial bind for legacy rows missing both binding and email).
- **Daily usage API key masking (`AUDIT-002`)** (`src/lib/db/repos/usageRepo.js`): keys daily-summary `stats.byApiKey` buckets by masked API key (`${apiKeyMasked}|${rawModel}|${provider || "unknown"}` or `"local-no-key"`) so raw API keys are never exposed in `GET /api/usage/stats` responses (`7d`/`30d`/`60d`/`all`) and the `lastUsed` overlay aligns with masked bucket keys.
- **Compatible-provider `/models` SSRF/redirect/proxy guard** (`src/app/api/providers/[id]/models/route.js`): replaces raw `timedFetch` with `fetchCompatibleModels()` enforcing `cache: "no-store"`, `redirect: "error"`, `8s` timeout, `proxyAwareFetch` when proxy/relay/`strictProxy` is configured, `guardedFetch` for direct requests, and `502` on proxy resolution failure.
- **Forced 401 token refresh** (`src/sse/services/tokenRefresh.js`): wires the previously unused `force` option into `checkAndRefreshToken()` (`(force && creds.refreshToken) || _shouldRefreshCredentials(provider, creds)`) so revoked tokens with future `expiresAt` refresh once during catalog discovery.

## Thinking Replay & Persistence

- **SQLite `thinkingCache` schema & backup exclusion** (`src/lib/db/schema.js`, `src/lib/db/backup.js`): bumps `SCHEMA_VERSION` from `9` to `10`, adds additive `thinkingCache` table and `idx_thinking_expiry`, keeps `KEEP_BACKUPS = 1`, and excludes `thinkingCache` from safety backups.
- **Provider-scoped replay stores & bounded observation** (`open-sse/services/{thoughtSignatureStore,claudeThinkingStore,codexThinkingStore}.js`, `open-sse/config/{defaultThinkingSignature,runtimeConfig}.js`, `open-sse/providers/schema.js`, `open-sse/translator/schema/{blocks,index,streamEvents}.js`): replaces `.tee()` buffering with single-reader `TransformStream` `observeThinking()` bounded by `THINKING_LIMITS` (`frameChars` 2 MiB, `streamChars` 8 MiB, `items` 256); wires per-provider `thinkingReplay` policies across 12 registries (`anthropic`, `antigravity`, `claude`, `codex`, `deepseek`, `gemini`, `gemini-cli`, `grok-cli`, `opencode-go`, `openrouter`, `vertex`, `xai`).
- **Executor, handler & translator integration** (`open-sse/executors/{antigravity,claude,codex,google-ai-plan}.js`, `open-sse/handlers/chatCore.js`, `open-sse/handlers/chatCore/nonStreamingHandler.js`, `src/sse/handlers/chat.js`, `open-sse/translator/formats/claude.js`, `open-sse/translator/index.js`, `open-sse/translator/request/{openai-to-gemini,openai-to-vertex}.js`, `open-sse/translator/response/gemini-to-openai.js`, `open-sse/utils/sessionManager.js`): forwards `accountChanged`, `reasoningScope`, and `claudeBinding` through all 3 `executor.execute()` sites (including ClinePass retry); removes synthetic default `thoughtSignature` injection during translation; preserves `CODEX_PERSISTENT` effort handling, `singleAccount`/`startupOverload` logic, `redacted_thinking` blocks under `isBlankThinkingBlock`, and all VansRouter RTK/Headroom/Caveman/Ponytail/OpenCode egress pool logic.

## Model Catalog Sync & Providers

- **Unified provider catalog discovery & background sync** (`src/lib/modelCatalog/{discovery,sync}.js`, `src/lib/db/repos/connectionsRepo.js`, `src/lib/db/index.js`, `src/instrumentation.js`, `src/app/api/providers/route.js`, `src/app/api/providers/[id]/models/route.js`, `src/sse/services/allowedModels.js`, `src/shared/utils/selectableModels.js`): introduces `discoverConnectionModels()` and `getProviderCatalog()` (`MAX_CONCURRENT_SYNCS=4`, backoff, `NEXT_PHASE` build guard, transactional `saveProviderCatalog` stale-account guard); exposes cached catalogs on `GET /api/providers?include=models`; adds `POST /api/providers/[id]/models` force-refresh; preserves live `model.kind` before regex fallback in `allowedModels.js`; keeps Antigravity `project` body + 200 warning degrade and Cline static fallback; removes `"cline"` from `DIRECT_RESOLVERS` so `strictProxy` works cleanly; preserves all `/v1/models` ACL checks and custom-provider multi-connection support.
- **CodeBuddy live metadata & overrides** (`open-sse/providers/{codebuddyCatalog,codebuddyMetadataOverride,codebuddyModelData,customCapsOverride}.js`, `open-sse/services/codebuddyModels.js`, `open-sse/providers/registry/{codebuddy-cn,codebuddy-intl}.js`): aligns CN/INTL catalogs with unified `CODEBUDDY_MODELS_SNAPSHOT`, supports aliased (`cbcn`/`cbai`) caps/thinking overrides, and restores persisted metadata on cold start.
- **Wave 1–5 provider, capability, usage & search updates**: updates 25 provider registries, `open-sse/providers/capabilities.js` (including `MUSE_EMBER_CAPS` with `thinkingCanDisable: false`, DeepSeek V4.1 vision aliases, `gemini-helium*`), `open-sse/providers/pricing.js`, `open-sse/providers/thinkingLevels.js`, `open-sse/executors/{default,github}.js`, `open-sse/utils/geminiLongDecode.js`, `open-sse/translator/concerns/thinkingUnified.js`, `open-sse/services/usage/openrouter.js`, `open-sse/services/minimaxModels.js`, ChatGPT unsupported-tool stripping, Cloudflare relay forwarded-header stripping, NVIDIA NIM `forceNonEmptyContentModels`, Jina Search (`async`/`await resolveBaseUrl`), Gemini display name (`Gemini (AI Studio)`), image usage persistence, per-API-key usage reporting, Codex `persistent` effort, Claude->OpenAI `modelMaxOutput` ceiling, and `/v1/models` performance caching.

## Frontend & UX

- **Catalog sync UI & shared selectors** (`src/shared/components/ModelSelectModal.js`, `src/app/(dashboard)/dashboard/providers/[id]/page.js`, `src/app/(dashboard)/dashboard/basic-chat/BasicChatPageClient.js`, `src/app/(dashboard)/dashboard/cli-tools/components/GenericCliToolCard.js`): switches model pickers to `/api/providers?include=models` and adds `Last sync` + `Refresh` controls for live-catalog providers.
- **Provider sorting & console log colors** (`src/app/(dashboard)/dashboard/providers/page.js`, console log components/helpers): sorts connected providers first (`hasActiveConnection: connected > 0`) and adds `normalizeLogEntry()`-backed log-level colorization compatible with PM2/Docker/plain-string logs.

## Dependencies & Maintenance

- **Security dependency updates** (`package.json`, `pnpm-lock.yaml`, `cli/package.json`, `cli/package-lock.json`, `gitbook/package-lock.json`): bumps `next`, `@next/env`, and `eslint-config-next` to `16.5.3`, `node-forge` to `^1.4.5`, `undici` to `^7.30.5`, and adds `semver@6` (`^6.3.2`) / `semver@7` (`^7.8.6`) overrides. Preserves digest-pinned `Dockerfile` (`@sha256:`), `docker-compose.yml` (`9router-data`), `VansAI` branding, `APP_NAME = "9router"`, and untouched `src/app/globals.css`.

## Deferred / Skipped Upstream Commits

- `bbeb1c13` (combo nested caps auto-switch): skipped — depends on `open-sse/services/capacityAdapter.js`, which is not present in VansRouter.
- `491df7cd` (OpenCode Free v2 tool contracts + `systemone`): skipped — VansRouter remains on OpenCode Free v1 (v2 returned HTTP 429 in blackbox probing) and `systemone` kind mapping is already present.
- `4f40dfc4` (Codex namespaced tools): deferred to post-`v0.94.0` to keep tool-translation blast radius bounded.
- `f19abe47`, `98cf9df5`, `ea8c3e41`, `e6214d74`, `6845ed99`: skipped as non-applicable/already-covered during upstream triage.

## Tests & Verification

- Added/updated regression suites across all 5 waves and the 5 pre-release P1 fixes (`codebuddy-live-metadata`, `codebuddy-metadata-refresh`, `codebuddy-model-capabilities`, `codebuddy-models-route`, `codebuddy-provider-models-route`, `antigravity-thought-signature-family`, `claude-thinking-store`, `antigravity-oauth-adapter`, `usage-api-key-attribution`, `security-core-fixes`, `v1-models-perf-6201`, and 14 route/catalog/snapshot test files).
- Pre-release audit: 10-agent read-only swarm vote (`5× claude-sonnet-5-5-high` + `5× gemini-helium-medium`) after fixing the 5 P1 findings — **10/10 RILIS** (0 P0/P1 blockers).
- `git -c core.whitespace=cr-at-eol diff --check 905a469e..HEAD`: clean.
- `npm run lint:undef`: `no-undef lint: clean` (exit `0`).
- `npm run lint`: `0 errors, 268 warnings` (exit `0`).
- `npm run test:server`: **3 passed | 0 failed** (`69.43ms`, exit `0`).
- `DATA_DIR=$(mktemp -d) npm test`: **617 passed | 19 skipped (636 files)** / **6401 passed | 123 skipped | 1 todo (6525 tests)** (`110.41s`, exit `0`).
- `SKIP_PREBUILD_LINT=1 npm run build`: pass (`next@16.5.3`, `✅ build complete`, exit `0`).
- Not live-verified in this environment: 19 skipped real-provider/e2e/benchmark test files requiring external credentials or live upstream services; Antigravity PKCE, CodeBuddy live metadata, and thinking replay persistence were verified via unit tests and mocked payloads only.

# v0.93.4 (2026-12-29)

Hardens first-time password changes against a hardcoded legacy value, removes a dead unauthenticated-check route, fixes `GeminiCLIExecutor.buildHeaders()` model propagation and Claude org-level OAuth usage errors, and replaces the dashboard background grid with a unique component-scoped VansRouter SVG wallpaper with bounded caching.

## Security & Auth

- **Initial password validation** (`src/app/api/settings/route.js`): replaced the hardcoded `"123456"` comparison during first-time password setup with `getInitialPassword()`. When `INITIAL_PASSWORD` is unset or empty, `getInitialPassword()` still defaults to `"123456"`; in production with a weak configured value it returns `null` (rejecting supplied `currentPassword` values with `401`); when a custom `INITIAL_PASSWORD` is configured, `"123456"` is rejected (`401`) and the configured value is accepted, matching `auth/login` and the password-change grant branch.
- **Dead route removal** (`src/app/api/auth/check/route.js`): deleted unused endpoint (zero callers across the repo; broken when `JWT_SECRET` was unset).

## Providers & Reliability

- **Gemini CLI `User-Agent` model propagation** (`open-sse/executors/gemini-cli.js`): updated `buildHeaders(credentials, stream = true, _url, model)` to read the 4th `model` argument passed by `BaseExecutor` instead of mutable `this._currentModel`, removing the instance field assignment from `transformRequest()`.
- **Claude org OAuth usage guard** (`open-sse/services/usage/claude.js`): returns a clear message on `401`/`403` responses matching `error.type`, `error.details.error_code`, or `error.message` (`oauth_not_allowed_for_organization` / `not allowed for this organization`) before falling back to the legacy admin usage endpoint.

## Frontend & UI

- **Unique VansRouter dashboard wallpaper** (`public/backgrounds/vans-pattern-light.svg`, `public/backgrounds/vans-pattern-dark.svg`, `src/shared/components/layouts/DashboardLayout.module.css`, `src/shared/components/layouts/DashboardLayout.js`): replaced the `landing-grid` background div with component-scoped `.stage` tiling a `400×400` SVG motif (`13,306 B` light/dark variants) plus ambient radial glows and a `prefers-contrast: more` / `prefers-reduced-transparency: reduce` fallback. Zero edits to `src/app/globals.css`.
- **Static asset proxy & cache headers** (`src/proxy.js`, `next.config.mjs`): excluded `backgrounds/` from `proxy.js` matcher so dashboard wallpaper SVGs bypass `dashboardGuard`, and added bounded `Cache-Control: public, max-age=86400, stale-while-revalidate=604800` headers for `/backgrounds/:path*` matching `/providers/:path*`.

## Tests & Verification

- Expanded regression tests in `tests/unit/security-core-fixes.test.js` covering: `GeminiCLIExecutor.buildHeaders()` exact `GeminiCLI/<ver>/<model>` `User-Agent` without `transformRequest()`; `src/app/api/auth/check/route.js` deletion; `src/proxy.js` `backgrounds/` exclusion and `next.config.mjs` `/backgrounds/:path*` cache header; `getClaudeUsage()` stopping on `403 error.type`, `401 error.details.error_code`, and `403` human message while falling back on non-JSON `403`; and `settings` `PATCH` first-time password branch rejecting `"123456"` (`401`) and accepting custom `INITIAL_PASSWORD` (`200`).
- `git -c core.whitespace=cr-at-eol diff --check`: clean (CRLF warning only on untouched pre-existing `start.sh`).
- `npm run lint:undef`: `no-undef lint: clean` (exit `0`).
- `npm run lint`: `0 errors, 260 warnings` (exit `0`).
- `npm run test:server`: **3 passed | 0 failed** (3 tests, `93.16ms`, exit `0`).
- `DATA_DIR=$(mktemp -d) npm test`: **601 passed | 19 skipped (620 files)** / **6291 passed | 123 skipped | 1 todo (6415 tests)** (`135.50s`, exit `0`).
- `SKIP_PREBUILD_LINT=1 npm run build`: pass (`✅ build complete`, exit `0`); verified `.next/standalone/public/backgrounds/vans-pattern-light.svg` and `vans-pattern-dark.svg` (`13,306 B` each).
- Not live-verified in this environment: Claude org-OAuth usage guard was verified with mocked payloads only (no restricted org account available), alongside the 19 skipped real-provider/e2e/benchmark test files requiring external credentials or services.

# v0.93.3 (2026-12-27)

Enforces limits and ACLs for presented API keys even when `requireApiKey` is `false` (via PR #220), consolidates API key extraction and Gemini native auth onto `authorizeModalityRequest`, prevents empty `Authorization: Bearer ` headers from shadowing fallback key headers, and closes pre-existing ACL gaps on `/v1/audio/voices` and `/v1beta/models`.

## Security & Reliability

- **Scoped API key enforcement when `requireApiKey=false`** (PR #220 by `@mrvishal2k2`: `ee0167ee`, `c6551dc4`, `99fdec87`, `55d24333`):
  - `src/sse/services/auth.js`: updated `authorizeModalityRequest()` to treat `requireApiKey` as whether a key is mandatory; when a valid key is presented with `requireApiKey=false`, limits (`checkKeyLimits()`) and downstream allow-lists still apply. Added `x-goog-api-key` and `?key=` extraction to `extractApiKey()`, and defaulted `Access-Control-Allow-Origin: *` on `keyLimitResponse()`.
  - `src/app/api/v1beta/models/[...path]/route.js`: enforced limits and ACLs on presented keys for Gemini native TTS even when `requireApiKey=false`, with CORS headers on denials.
- **Empty `Bearer ` header fix** (`src/sse/services/auth.js`, `src/dashboardGuard.js`): trimmed `Authorization: Bearer ` tokens so blank values do not short-circuit fallback extraction (`x-api-key`, `x-goog-api-key`, `?key=`).
- **`/v1/audio/voices` provider ACL** (`src/app/api/v1/audio/voices/route.js`): added `isProviderAllowed(auth.apiKeyInfo, provider)` check so keys allowing `tts` cannot list voices for disallowed providers (`403` with CORS headers).
- **`/v1beta/models` kind ACL** (`src/app/api/v1beta/models/route.js`): added `isKindAllowed(apiKeyInfo, model.kind || model.type || "llm")` filtering so keys scoped to `llm` no longer list disallowed modality models (e.g. `tts`).

## Auth Architecture Cleanup

- **Gemini native auth consolidation** (`src/app/api/v1beta/models/[...path]/route.js`): deleted duplicate `extractGeminiClientApiKey()` and delegated `validateGeminiNativeClientKey()` directly to `authorizeModalityRequest()` (gains `isTrustedInternalRequest` bypass, removes redundant `limitDenied` response wrapping, and drops unused `checkKeyLimits`, `isKindAllowed`, and `getSettings` imports; `-30` lines net).
- **`/v1beta/models` key extraction cleanup** (`src/app/api/v1beta/models/route.js`): deleted duplicate `extractGeminiKey()` in favor of canonical `extractApiKey()` (also enabling `x-api-key` support on `/v1beta/models`; `-13` lines net).

## Tests & Verification

- Updated `tests/unit/gemini-native-endpoint.test.js` mock to delegate `authorizeModalityRequest` key extraction through the real `extractApiKey()`.
- Added isolated regression tests in `tests/unit/security-core-fixes.test.js` covering PR #220's 4 key transports (`Bearer`, `x-api-key`, `x-goog-api-key`, `?key=`), empty `Bearer ` fallback to `x-goog-api-key`, `/v1/audio/voices` provider denial (`403`), `/v1beta/models` kind filtering, and trusted internal CLI token bypass on Gemini native TTS.
- `git -c core.whitespace=cr-at-eol diff --check`: clean (CRLFs only on untouched pre-existing `start.sh`).
- `npm run lint:undef`: `no-undef lint: clean`.
- `npm run lint`: `0 errors, 260 warnings` (exit `0`).
- `npm run test:server`: **3 passed | 0 failed** (3 tests).
- `DATA_DIR=$(mktemp -d) npm test`: **601 passed | 19 skipped (620 files)** / **6288 passed | 123 skipped | 1 todo (6412 tests)** (`111.22s`, exit `0`).
- `SKIP_PREBUILD_LINT=1 npm run build`: pass (`✅ build complete`, exit `0`).
- Not live-verified in this environment: the 19 skipped real-provider/e2e/benchmark test files requiring external credentials or services.

# v0.93.2 (2026-12-27)

Updates Antigravity and 11 subscription/OAuth provider model catalogs, aligns capabilities/pricing/thinking-level metadata, fixes Gemini 4 no-intent `thinkingBudget` injection and `gemini-nano-banana-3` image/capability/quota wiring, and removes dead token-refresh/icon/registry code.

## Providers & Models

- **Antigravity** (`open-sse/providers/registry/antigravity.js`, `open-sse/services/usage/google.js`, `src/sse/services/antigravityQuota.js`):
  - Added `gemini-4-carbon{,-high,-medium,-low}`, `gemini-helium{,-xhigh,-high,-medium,-low}`, and image generation model `gemini-nano-banana-3`.
  - Removed 13 retired IDs (`gemini-3.7-flash-*`, `gemini-3.6-flash-*`, `gemini-3.1-pro-{high,low}`, `gemini-pro-agent`, `claude-sonnet-4-6`, `claude-opus-4-6-thinking`, `gpt-oss-120b-medium`, `gemini-3-pro-image`). Retained `gemini-3.8-flash-*` → `gemini-3.8-flash-tiered(*)`.
- **Claude** (`open-sse/providers/registry/claude.js`, `src/shared/constants/cliTools.js`): added `claude-opus-5-6` (placed as `models[0]` default validation model at the `$5/$25` Opus tier instead of `$8/$40` Fable) and `claude-sonnet-5-6`; removed retired 4.x entries (`claude-opus-4-8`, `claude-opus-4-7`, `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-opus-4-5-20251101`, `claude-sonnet-4-5-20250929`) while keeping `claude-haiku-4-5-20251001`; updated CLI tool references to `cc/claude-opus-5-6` and `cc/claude-sonnet-5-6`.
- **OpenCode Go** (`open-sse/providers/registry/opencode-go.js`): added `step-5`, `glm-5.4`, `minimax-m4`, `qwen4-max` (`claude`), `deepseek-v4.1-flash-fast`, `glm-5.3-fast`, `kimi-k3.1-pro-fast`, `muse-ember-1.1` (`openai-responses`), and `claude-haiku-5-5` (`claude`).
- **OpenCode Zen** (`open-sse/providers/registry/opencode-zen.js`): added `gpt-6.3-astra`, `muse-ember-1.1`, `grok-4.7`, `amazon-ergo-1.0`, `deepseek-v4.1-flash-fast`, `glm-5.3-fast`, `kimi-k3.1-pro-fast`, 8 curated `-free` chat/responses IDs (`deepseek-v4-flash-free`, `mimo-v2.6-flash-free`, `mimo-v2.5-free`, `ling-3.0-flash-fin-free`, `nemotron-3-ultra-free`, `nemotron-3.5-lightning-free`, `muse-spark-1.3-contributor-free`, `muse-spark-1.2-contributor-free`), and `jev-1.13-free` (`systemone`). Updated the registry comment to match the curated `-free` entries.
- **GitHub Copilot** (`open-sse/providers/registry/github.js`): added `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `mai-code-2`, `mai-code-2-flash`, `kimi-k3.1-pro`, and `grok-4.7`.
- **Other subscription registries**:
  - `gemini-cli.js`: removed `gemini-3.7-flash-preview`.
  - `qoder.js`: added `smodel` and `cmodel`; removed `qmodel_preview` and `gm51model`.
  - `minimax-code.js` & `minimax-code-global.js`: added `MiniMax-M4` and `MiniMax-M3.1-Flash`.
  - `glm.js`: added `glm-5-turbo`.
  - `muse.js`: added `muse-ember-1.1`, `muse-ember-1.0`, and `muse-wonder-1.0`.
  - `codebuddy-intl.js`: removed `glm-5.0` and `glm-4.7`.

## Reliability & Compatibility

- **`gemini-nano-banana-3` end-to-end wiring** (`open-sse/executors/antigravity.js`, `open-sse/handlers/imageProviders/antigravity.js`, `open-sse/handlers/chatCore.js`, `open-sse/providers/capabilities.js`, `open-sse/providers/visionPatterns.js`, `src/sse/services/antigravityQuota.js`, `open-sse/services/usage/google.js`):
  - Added `/nano-?banana/i` matching in `IMAGE_MODEL_PATTERNS`, `imageProviders/antigravity.js`, and `chatCore.js` (also treating `modelType === "image"` as non-streaming image generation) so requests are no longer silently rewritten to `gemini-3.1-flash-image` or sent via SSE.
  - Added `*nano-banana*` image-output capability pattern before `*gemini*`, added `"nano-banana"` to `NOT_VISION`, excluded `nano-banana` from the `"gemini"` chat quota family bucket, and added `'gemini-nano-banana-3'` to `importantModels`.
- **Gemini 4 no-intent `thinkingBudget` fix** (`open-sse/translator/concerns/thinkingUnified.js`): stopped injecting `thinkingBudget: -1` for `gemini-level` models matched by `isGemini4Model(cleanModel)` when the client omits thinking intent (emits `{ includeThoughts: true }` only). Non-Gemini-4 `gemini-level` models retain `{ thinkingBudget: -1, includeThoughts: true }` for backward compatibility.
- **Capabilities, pricing & thinking levels** (`open-sse/providers/capabilities.js`, `open-sse/providers/pricing.js`, `open-sse/providers/thinkingLevels.js`):
  - Added `*gemini-4-carbon*` and `*gemini-4-neon*` capability patterns so Antigravity/other providers inherit `pdf: true`, `longDecode: true` (and `nonStreamingHopTokens: 32768` on Carbon).
  - Kept `4/20` and `3/15` pricing scoped to `PROVIDER_PRICING.gemini` to preserve the existing `commandcode-new-models.test.js` contract (`2/10` on `commandcode`/`antigravity`).
  - Aligned `PROVIDER_CAPABILITIES["opencode-go"]["muse-ember-1.1"]` with `opencode-zen` (`MUSE_EMBER_CAPS`, `openai-responses`, `thinkingCanDisable: false`, `maxOutput: 270000`).
  - Added `AG_HELIUM_CAPS`, `CLAUDE_5_6_CAPS`, `AG_HELIUM_LEVELS`, and `caps.thinkingLevels` precedence in `thinkingLevels.js`.

## Cleanup

- Removed unused token-refresh provider stubs and exports: `open-sse/services/tokenRefresh/providers/{trae,windsurf,zed}.js`, corresponding exports in `open-sse/services/tokenRefresh/providers/index.js` and `open-sse/services/tokenRefresh.js`, and dead `TRAE_CONFIG` / `WINDSURF_CONFIG` / `PROVIDERS.{TRAE,WINDSURF}` constants in `src/lib/oauth/constants/oauth.js`.
- Removed unused asset `public/providers/kimi-coding.webp`.
- Removed dead/unreferenced fields and commented imports: `messagesUrl` (`open-sse/providers/registry/github.js`), `cacheTTLMs` (`open-sse/providers/registry/glm.js`), and commented-out `trae.js`/`windsurf.js` imports (`open-sse/providers/registry/index.js`).
- Removed duplicate patterns/orphaned entries in `capabilities.js` and `pricing.js`.

## Tests & Verification

- Updated catalog/integration tests (`antigravity-gemini-37-catalog`, `codebuddy-intl-capabilities`, `combo-presets`, `gemini-37-integration`, `opencode-go-models`, `opencode-zen-models`, `provider-catalog-invariants`) and added regression tests in `tests/unit/gemini-4-hydrogen.test.js` covering Gemini 4 no-intent `thinkingConfig`, `gemini-nano-banana-3` capability/quota classification, and `gemini-4-carbon` pricing/PDF capability.
- `git -c core.whitespace=cr-at-eol diff --check`: clean (CRLFs only on untouched pre-existing `start.sh`).
- `npm run lint:undef`: `no-undef lint: clean`.
- `npm run lint`: `0 errors, 260 warnings` (exit `0`).
- `npm run test:server`: **3 passed | 0 failed** (3 tests).
- `DATA_DIR=$(mktemp -d) npm test`: **601 passed | 19 skipped (620 files)** / **6270 passed | 123 skipped | 1 todo (6394 tests)** (`81.52s`, exit `0`).
- `SKIP_PREBUILD_LINT=1 npm run build`: pass (`✅ build complete`, exit `0`).
- Not live-verified in this release run: the 19 skipped real-provider/e2e/benchmark test files requiring external credentials or services, and live upstream inference probes for newly added `muse-ember-1.1` / `step-5` / `mai-code-2` / `smodel` / `cmodel` models (dynamic or external-auth catalogs).

# v0.93.1 (2026-12-24)

Fixes HTTP/1.1 connection starvation that made `/dashboard/endpoint` appear stuck on loading skeletons after visiting `/dashboard/quota`, adds non-SSE gzip response compression in `custom-server.js`, cuts `/api/providers` payload for ACL resolution via `?summary=1`, cleans up dashboard UI/accessibility anomalies, and makes GitHub Release creation idempotent in the release workflow.

## Performance & Reliability

- **Quota Tracker connection starvation fix** (`src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js`): added an `AbortController` ref to cancel in-flight `/api/usage/[connectionId]` and `/api/providers/client` requests on refresh or unmount, replaced unbounded `Promise.all` with module-scope `runWithConcurrency` capped at 4 concurrent requests, and removed dead `refreshingAllRef` state. Eliminates HTTP/1.1 6-connection exhaustion when navigating away from `/dashboard/quota` back to `/dashboard/endpoint`.
- **Lean ACL provider summary** (`src/app/api/providers/route.js`): added `?summary=1` returning only `{ provider, alias }` connection entries alongside `aliasMap` and `providers` (skips `getProviderNodes()` and full connection serialization). Cuts `/dashboard/endpoint` transfer for `/api/providers` from **968,171 B** to **5,073 B** gzipped (`58,067 B` raw) while leaving the default response unchanged.
- **Endpoint abort & error safety** (`src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js`): switched `fetchData` to `/api/providers?summary=1`, propagated an unmount `AbortController` into `fetchData`, `loadSettings`, and `refreshHeadroomStatus`, and moved `keysRes.json()` inside `if (keysRes.ok)` so non-JSON errors do not abort sibling loads.
- **Non-SSE gzip compression** (`custom-server.js`): added stdlib `zlib.createGzip()` wrapper (`attachGzipCompression`) with `acceptsGzip` (`q=0` respected), `appendVary`, and `applyHeaders` for compressible `text/html`, `text/css`, `application/javascript`, `text/javascript`, `application/json`, and `text/x-component` responses. Excludes `HEAD`, `204`/`304`, `/api/v1/`, `*/stream`, pre-encoded responses, and `text/event-stream`, and forwards `gzip.on("drain")` to `res.emit("drain")` to prevent backpressure deadlocks on >64KB streamed chunks. Note: `next.config.mjs` rewrites `/v1/*` to `/api/v1/*`, so non-SSE JSON on `/v1/*` is still eligible for gzip while SSE bypasses via `Content-Type`.
- **Dev-safe static cache header** (`next.config.mjs`): gated the `/_next/static/:path*` `Cache-Control: immutable` header with `process.env.NODE_ENV !== "development"` so dev HMR chunks are not cached indefinitely.

## Frontend & Accessibility

- **Dashboard shell & prefetch cleanup** (`src/shared/components/layouts/DashboardLayout.js`, `Sidebar.js`, `Header.js`, `HeaderMenu.js`): removed `key={pathname}` on `<Header>` to stop full remounts and `/api/auth/status` refetches on every route change, reset inner scroll container `scrollTop = 0` on `pathname` changes, added `prefetch={false}` to all 7 sidebar `<Link>` elements, changed mobile `<aside>` from `min-h-full` to `h-full`, lazy-loaded `DonateModal` via `next/dynamic`, and gated `DonateModal`/`ChangelogModal` mounting on open state.
- **Dead polling removal** (`src/app/(dashboard)/dashboard/providers/components/ModelAvailabilityBadge.js`): removed unreachable 30s `/api/models/availability` polling, `useNotificationStore` subscription, and commented-out trigger dead code; retained a `null`-returning stub export.
- **Provider icons & fallback accessibility** (`src/shared/components/ProviderIcon.js`, `src/shared/utils/providerIcon.js`, `open-sse/providers/registry/selfhosted-{embedding,stt,tts}.js`): added `imgRef` check for SSR-failed images (`complete && naturalWidth === 0`), added `role="img"` / `aria-label` (or `aria-hidden`) parity on `a6api` and fallback `<span>` elements, short-circuited dynamic `openai-compatible-*` / `anthropic-compatible-*` icon lookups to avoid 404 requests, and changed invisible `#ffffffff` fallback colors to `#64748B`.
- **Endpoint & dashboard UI fixes**:
  - Added distinct `aria-label` attributes for Tunnel/Tailscale/Local endpoint URL inputs and copy buttons (`EndpointPageClient.js`, `EndpointRow.js`).
  - Moved `src/app/dashboard/settings/pricing/page.js` into `src/app/(dashboard)/dashboard/settings/pricing/page.js` so it inherits `DashboardLayout` and the dashboard error boundary.
  - Added missing `Header.js` `getPageInfo` entries for `/pxpipe` and `/settings/pricing` (using subset-included `savings` icon).
  - Removed duplicate `⚠️` prefix from `RISK_NOTICE` (`src/shared/constants/providersDisplay.js`).
  - Deduplicated repeated `active` badges (`proxyPoolsComponents.js`) and duplicate body `<h1>` headings (`proxy-pools/page.js`, `proxy-fitness/page.js`).
  - Widened combo strategy selector from `sm:w-[200px]` to `sm:w-[228px]` (`combos/page.js`) so `"Fusion — panel + judge"` no longer clips.

## Release Infrastructure

- Created GitHub Release idempotently from the matching `CHANGELOG.md` section after GHCR promotion (`36c76852`).
- Switched the inline release-notes extractor in `.github/workflows/release.yml` to a single-quoted heredoc (`NOTES_FILE="$notes_file" node <<'EOF'`) to satisfy `shellcheck` `SC2016` (`b011d74b`).

## Tests & Verification

- Added gzip streaming test in `tests/unit/custom-server-h2c.test.cjs` verifying >64KB streamed gzip with backpressure `drain`, duplicate `Set-Cookie` array headers, `Vary: Accept-Encoding`, and bypass rules (`HEAD`, `204`, `304`, `gzip;q=0`, `/api/v1/`, `*/stream`, `text/event-stream`).
- `git -c core.whitespace=cr-at-eol diff --check`: clean.
- `npm run lint:undef`: `no-undef lint: clean`.
- `npm run test:server`: **3 passed | 0 failed** (3 tests).
- `DATA_DIR=$(mktemp -d) npm test`: **601 passed | 19 skipped (620 files)** / **6267 passed | 123 skipped | 1 todo (6391 tests)**, exit `0`.
- `SKIP_PREBUILD_LINT=1 npm run build`: pass (`✅ build complete`).
- Live local verification against production build on `http://localhost:20128`:
  - Authenticated Lighthouse `/dashboard/endpoint`: mobile Perf **73 → 82** (LCP **13.4s → 4.0s**, transfer **2.59 MB → 395 KB**, unused JS **418.7 → 53.0 KiB**, A11y **90 → 96**); desktop Perf **87 → 99** (LCP **2.5s → 0.8s**, A11y **90 → 96**).
  - Playwright sidebar repro & sweep: `blankCaptured` **true → false**, `stuckRows` **4 → 0**, `scrollTop` **40 → 0**, **21/21** sidebar routes and **69/69** provider detail pages passed with **0 `pageerror`** and **0 HTTP `5xx`**, and **18/18** screenshots checked (`brokenImgs: []`, no horizontal overflow).
- Not live-verified in this environment: the 19 skipped real-provider/e2e/benchmark test files requiring external credentials or services, and `ChangelogModal` trigger interaction (manual locator timed out; `DonateModal` and `KeyAclModal` verified open).

# v0.93.0 (2026-12-20)

Syncs upstream `decolua/9router` `v0.5.119..v0.6.3` in audited waves while preserving VansRouter customizations (multi-connection custom nodes, ACL, ZCode, Ponytail/Caveman/pxpipe, branding, and `allowRemoteNoApiKey`), reverts OpenCode Free WARP egress rotation, hardens auth/SSRF/OAuth boundaries, fixes `node:sqlite` fallback for volume migration, and moves CVE overrides to `pnpm.overrides`.

## Features (Upstream Sync v0.5.119..v0.6.3)

- Synced upstream provider registries, models, translators, executors, OAuth flows, and search handlers (`ace5175c`).
- Added API key `note` metadata and usage/expiry limits with SQLite migration `009-add-api-key-note-and-limits.js`, unified Edit modal, Claude compaction (`compactModel` UI + settings route), RTK and prompt-preset updates, and streaming/topology updates (`849e1117`).
- Synced dashboard UI, i18n, `ProviderTopology.module.css` (without modifying global CSS), and dashboard performance updates (`b54b44c4`).

## OpenCode Free

- Reverted WARP egress rotation for OpenCode Free back to standard upstream behavior (`f330e32f`), retaining the non-WARP pool-benched wait fix.
- Restored `systemoneConfig` on `open-sse/providers/registry/opencode.js` and allowed static `kind: "systemone"` models (`oc/jev-1.13-free`) through `src/sse/services/allowedModels.js` and `/v1/models/systemone` while keeping `OPENCODE_FREE_MODEL_IDS` limited to the 7 chat LLM IDs (`7049fd07`, `b175287e`).

## Security & Auth

- Enforced `authorizeModalityRequest` (API key expiry, quota limits, and kind/provider/model ACL) across SSE handlers (`ef896cb0`) and auxiliary routes: `/api/v1/messages/count_tokens`, `/api/v1/audio/voices` (replaces unauthenticated HTTP self-fetch with direct `elevenlabs`/`deepgram`/`inworld` voice handler calls), `/api/v1/models/info`, `/api/v1/models/[kind]` (adds `systemone` slug and per-model `isKindAllowed`), `/api/v1beta/models`, and `/api/v1beta/models/[...path]` (`b175287e`).
- Blocked client-supplied search `baseUrl` token exfiltration in `resolveProviderBaseUrl` and enforced `isComboAllowed` for nested combos (`ef896cb0`).
- Hardened `src/shared/utils/ssrfGuard.js` for IPv6 ranges, `opts.all` lookup handling, per-hop redirect validation (`ef896cb0`), shared cross-origin sensitive header stripping (`authorization`, `proxy-authorization`, `x-api-key`, `cookie`, `x-subscription-token`), and `301`/`302`/`303` `POST`→`GET` rewrite dropping `body`, `content-type`, and `content-length` in both `guardedFetch` and `fetchPublic` (`b175287e`).
- Hardened OAuth callback proxy routes (`src/app/api/oauth/[provider]/[action]/route.js`, `src/lib/oauth/utils/server.js`): validated `app_port` integer range (`1..65535`), guarded Mode A exchange with `session.status !== "pending"`, and redacted `codeVerifier`, `nonce`, and `meta` from `poll-status` responses (`b175287e`).
- Moved CVE overrides (`cross-spawn@^7.1.2`, `dompurify@^3.5.1`, `@typescript-eslint/typescript-estree>minimatch@^11.0.12`) from top-level npm `overrides` to `pnpm.overrides` and synced `pnpm-lock.yaml` (`node-forge@1.4.5`, `cross-spawn@7.1.2`, `dompurify@3.5.1`, `minimatch@11.0.19`) and `cli/package-lock.json` (`90b77fc3`, `34a2b11a`).

## Providers & OAuth

- Updated `src/shared/components/OAuthModal.js` with `DEVICE_CODE_EXTRA_KEYS` including `opendesign-go: ["_deviceSecret"]` and forwarded `data.nonce` to `start-proxy` for `chatgpt` (`b175287e`), plus `FIXED_PORT_PROXIES` and xAI fallback (`dde8db8f`).
- Extracted `src/app/api/providers/[id]/test/probeRegistryProvider.js` (`testUtils.js` stays at 979 lines): rejects blank/whitespace keys and `"public"` on `opencode-zen`, supports `auth.apiKey`/`auth.query`/`auth.anthropicVersion`, and dispatches `agentrouter` and `muse-spark-web` (`7049fd07`, `b175287e`).
- Overrode `refreshCredentials` in `OpenCodeExecutor` (`opencode-zen`; `opencode` free stays `null`) and `OpenCodeGoExecutor` via `refreshOpencodeToken`, and added `nous`, `xai`, and `gitlab` refreshers in `DefaultExecutor` (`b175287e`).
- Parameterized `resolveMiniMaxModels` for `minimax-cn` (`api.minimaxi.com` + `minimaxCnProvider.models`, provider-scoped cache keys) and registered `minimax-cn` in `LIVE_MODEL_RESOLVERS` and `PROVIDER_MODELS_CONFIG` (`b175287e`). `open-sse/providers/registry/minimax.js` `imageConfig.baseUrl` remains on `api.minimaxi.com` as pinned by `tests/unit/image-generation.test.js`.
- Deduplicated `MODEL_CAPABILITIES`, fixed `qoder-cn` usage dispatch, `vertex` service-account refresh, `authQuery` URL encoding, and added 24 PNG provider icon mappings (`aa56d3ea`).
- Restored Wave 1 imports (`getGeminiThoughtSignatureSync` in `antigravity.js`, `elevenlabs/models/route.js` TTS import, `isFreeModel` in `pricing.js`) and reconciled Wave 4 tests/contracts (`7dafce4f`, `19768823`).

## Reliability & Frontend

- Fixed `stream.js` `flush()` pending-count handling, split `claudeCloaking.js` and `claudeBetaAndErrors.js`, and hardened `ClaudeExecutor` `clientTool`/capture bounds (`4b6ddbc5`, `ef896cb0`).
- Fixed `src/i18n/runtime.js` `processTextNode` `_lastTranslated` loop guard, `reloadSeq`, and `RuntimeI18nProvider` `lang` sync (`e2f28f68`, `dde8db8f`).
- Fixed `HermesToolCard` and `CodexToolCard` icon paths (`.png` → `.webp`), `claude-settings` `DELETE` clearing `compactModel`, `ClaudeToolCard` validating `compactModel` via `isValidClaudeCompactModel`, optimistic toggle rollback in `TokenSaverClient` and `EndpointPageClient` (`handleRtkEnabled` routed through `patchSetting`), and `Header.js` `/proxy-fitness` + `AI_PROVIDERS[providerId]` breadcrumb lookup (`dde8db8f`, `b175287e`).
- Added `node:sqlite` (`DatabaseSync`) compatibility fallback to `loadDatabaseConstructor()` in `docker/migrate-legacy-volume.cjs` when `better-sqlite3` native bindings are unavailable, and updated `tests/unit/legacy-volume-migration.test.js` and `tests/unit/request-details-tab.test.js` to use it (`5922d818`).

## Tests

- `corepack pnpm test` (isolated `DATA_DIR`): **601 passed | 19 skipped (620 files)** / **6266 passed | 123 skipped | 1 todo (6390 tests)**, exit `0`.
- `node scripts/lint-undef.cjs`: clean. `corepack pnpm run lint`: **0 errors** (260 warnings).
- `corepack pnpm run build`: pass (`✅ build complete`).
- `git -c core.whitespace=cr-at-eol diff --check`: clean.
- Not live-verified in this environment: the 19 skipped integration/real-provider test files (require external credentials) and full browser E2E flows. Live HTTP checks were limited to `opencode.ai/zen/v1/models` and `/zen/v1/chat/completions` auth probes (`401` on fake Bearer keys, `200` on anonymous/`public`/whitespace for `/zen/v1/models`).

# v0.92.9 (2026-12-02)

Fixes the provider-resolution and OAuth-reporting defects behind #212 and #213, and hides the discontinued MiMo Free channel. OpenCode Free's upstream 429 is not addressed here (see below).

## Provider Resolution (#213)

- `open-sse/services/model.js` now derives the alias map from `uiAlias` as well as `alias`/`aliases`, and applies provider ids in a second pass so a provider id can never be shadowed by another provider's alias. Before this, the dashboard emitted `${uiAlias}/${model}` strings that the SSE layer could not resolve: `pa/perplexity/sonar`, `voyage/voyage-3-large`, and `a6/gpt-5.6-sol` all failed to reach their provider.
- `muse-spark-web` no longer claims the `muse` alias (`uiAlias: "muse"` and `aliases: ["muse"]` removed). The picker now emits `muse-spark-web/muse-spark`; `muse/muse-spark` continues to resolve to the Meta Model API provider, as before. The collision was the cause of the phantom model in the #213 report.
- Compatibility: saved model strings that used `muse/muse-spark` for the web provider need to be re-selected as `muse-spark-web/muse-spark`; ACL entries that stored `"muse"` for the web provider likewise need re-selection. No previously-working resolution target changed.

## MiMo Free (#213)

- `mimo-free` is now `hidden: true` and no longer opts into `liveCatalog`. Xiaomi ended the free MiMo channel and every `/api/free-ai/*` path answers 404. Hiding is a catalog-only decision: `resolveProviderAlias("mimo-free")` and existing `mmf` connections keep working, but the provider no longer appears in the LLM picker, ACL list, or free-tier catalog.

## Provider OAuth (#212)

- Device-code polling (`src/lib/oauth/providers.js`) catches a failing `postExchange` and returns `{ success: false, error: "exchange_failed", errorDescription, fatal: true }` instead of throwing. For Muse this is the API-key mint that runs after the grant; the device code is one-shot, so re-polling could never recover and the modal spun until the 600 s deadline. The poll route now returns 200 with `fatal: true`, which the modal treats as terminal. The pending contract and the success path are unchanged.

## Tests

- New `tests/unit/provider-alias-resolution.test.js` asserts, registry-wide, that every provider id resolves to itself, every visible provider's picker alias round-trips through `parseModel`, no token is claimed by two providers, and `muse`/`muse-spark-web` stay separate (#213).
- New `tests/unit/oauth-postexchange-fatal.test.js` covers the fatal contract: a failed mint returns `fatal: true`, `authorization_pending` is still `pending`, and a successful mint is untouched.
- Updated `tests/unit/mimo-free.test.js` and `tests/unit/muse-spark-provider.test.js` for the catalog and alias changes.
- Focused suites: **57/57** pass. `pnpm test`: **5637 passed**, 123 skipped, 1 todo (5761 total). `pnpm run build`: pass.
- Not verified live: the Muse key mint needs an active subscription; OpenCode Free still returns 429 `FreeUsageLimitError` from this host across `/zen/v1` and `/inference/v1` with and without TLS impersonation, so its upstream transport is intentionally unchanged in this release.

# v0.92.8 (2026-11-28)

Repairs the OAuth wiring for the providers shipped in #181 and fixes the correctness issues found in the follow-up audit.

## Provider OAuth

- Registered `nous`, `minimax-code`, `minimax-code-global`, and `muse` in the live OAuth registry (`src/lib/oauth/providers.js`). The OAuth API route imports `@/lib/oauth/providers`, which resolves to that file; the PR had added the new providers only to `src/lib/oauth/providers/index.js`, so every connect attempt returned HTTP 500 `Unknown provider: nous|minimax-code|minimax-code-global`. This is the fix for the report on #181.
- Deleted `src/lib/oauth/providers/index.js`: it was imported by nothing and 19 of its local imports did not exist. The per-provider handlers it referenced remain in place.
- Device-code polling now forwards `extraData` in the generic PKCE branch, so MiniMax Code's user-code variant (device-code responses without a `device_code`) can complete the flow.
- The OAuth modal's device-code list is now the shared `src/shared/constants/oauthProviders.js` constant and includes `muse`. A new invariant test asserts every listed provider resolves through the live registry.

## Reliability & Compatibility

- Provider "Test All" now supports `minimax-code` / `minimax-code-global`; expired tokens refresh through the canonical `refreshProviderCredentials` path instead of the hand-rolled fallback.
- Models listing accepts OAuth-only connections (`apiKey || accessToken`), fixing the 400 on MiniMax Code.
- MiniMax Code usage requests honor the per-connection proxy; requests without a connection proxy keep using bare fetch so the global proxy patch still applies.
- MiniMax quota normalization now remaps only a 403 that names the balance. `insufficient permissions` stays 403 and reaches the refresh path; 402 keeps its `billing_error` classification and longer cooldown.
- Thinking normalization preserves `output_config.format` (structured output/json schema) while rewriting `output_config.effort`.
- OpenAI-compatible nodes resolve the target format from the stored `providerSpecificData.apiType`, so editing a node between `chat` and `responses` no longer sends a body that disagrees with the URL.
- Provider icons serve the shipped `nous.png`; MiniMax Code registries use the canonical `oauth.deviceCodeUrl` key.
- Removed two no-op MiniMax M3.1 thinking-level rows and bounded the refresh-dedup cache (500 entries plus a TTL sweep) so rotated refresh tokens are not retained for the process lifetime.

## Tests

- New `tests/unit/oauth-provider-wiring.test.js` (fails before this change with `Unknown provider: nous`), `tests/unit/thinking-output-config.test.js`, and `tests/unit/openai-compatible-target-format.test.js`.
- Updated `tests/unit/minimax-code.test.js` for the 402/403 split and permission-error passthrough.
- `pnpm test`: **5628 passed**, 123 skipped, 1 todo (5752 total). `pnpm run test:server`: **2/2**. `pnpm lint:undef`: clean. `pnpm run lint`: **0 errors** (308 pre-existing warnings). `pnpm run build`: pass.
- No live provider OAuth handshake was performed (no provider credentials in this environment); the fix is verified at the registry, route-branch, and unit level.

# v0.92.7 (2026-11-28)

Security hardening and release-pipeline fixes from the open-PR audit, plus white-box coverage for the OpenCode WARP rotation.

## Security

- MITM Root CA private key is written with mode `0600` and existing keys are retrofitted when the CA is generated, loaded, or the MITM server starts (`#206`). The chmod is best-effort on POSIX and never blocks the key from being used.
- `restrictPrivateKeyPermissions` is covered for already-restricted keys, missing keys, unusable input, and `chmod` failure (EPERM).

## Release Infrastructure

- npm publish verification now waits up to **90 minutes** (180 × 30 s) with a 120-minute job timeout, and the failure-recovery docs describe npm's asynchronous publish processing (`#207`). This fixes the repeated `publish-npm` failures on v0.92.5/v0.92.6, where npm listed the version 40–55 minutes after accepting it.
- The release-hardening contract test now requires at least 60 minutes of registry visibility and checks the new diagnostic messages.

## Tests

- New `tests/unit/warp-egress-whitebox.test.js`: probe parsing (`warp=on/off`, empty trace, curl failure), `docker rm` failure tolerated, `docker run` failure with lock release, readiness-deadline timeout with a reusable lock, and container/port/image environment overrides.
- Extended `opencode-warp-rotation.test.js` (rotation failure → 60 s wait, rotator rejection → fail-closed 503, no pool bench), `noauth-proxy-fallback.test.js` (WARP with zero pools), and `mitm-key-permissions.test.js` (chmod branches).
- Focused white-box set: **46/46 pass**. Full suite: **5615 passed**, 123 skipped, 1 todo; the 4 `codex-stt-*` failures reproduce on the unmodified tree (pre-existing).
- `pnpm run build`: pass.

## Repository Maintenance

- Closed six superseded PRs (`#181`, `#180`, `#179`, `#177`, `#174`, `#67`) after verifying their files are identical on main or their test files pass there; merged `#206` and `#207`.

# v0.92.6 (2026-11-28)

Hardening for the scoped OpenCode-free WARP egress after concurrency and failure stress testing.

## Reliability

- WARP cooldown now verifies the container is still running (`docker inspect -f {{.State.Running}}`): a deleted container is recreated immediately instead of being masked by the cached address for the rest of the cooldown.
- Rotation interval raised from 15 s to 60 s and the readiness budget from 20 s to 45 s. Repeated recreations hit Cloudflare registration throttling; the old budget reported `rotation failed` at 20 s while the tunnel became ready at ~24 s. Rotations remain serialized, so concurrent refusals share one recreation.
- OpenCode Go and all other providers remain unchanged: account fallback only, no WARP, no rotation headers.

## Tests

- `tests/unit/warp-egress.test.js` now covers four cases: normal recreation, cooldown reuse, dead-container recreation (liveness override), and one shared recreation for concurrent refusals.
- `pnpm test`: **5598 passed**, 123 skipped, 1 todo. The 4 `codex-stt-*` failures reproduce on the unmodified tree (pre-existing); no new failures.
- Live stress on the running gateway: after killing the container, a request recreated it in 7.5 s; killing it again and firing 6 concurrent `stream:true` requests produced exactly one recreation, all fail-closed 503s (`Retry-After` 2 or 60) and no `rotation failed`; 3 concurrent OpenCode Go requests returned 200; `/api/health` ok, `/api/ready` 200, PM2 restarts unchanged.

## Release Infrastructure

- v0.92.5 npm and GHCR promotion completed after npm's staged-publish window elapsed; the failed `publish-npm` job was rerun idempotently. This patch supersedes 0.92.5 with the stress fixes.

# v0.92.5 (2026-11-28)

Scoped WARP egress for the OpenCode free lane, plus the all-benched rotation wait fix found by black-box testing.

## Features

- **OpenCode Free — Reconnect / WARP mode.** `providerStrategies.opencode.rotateStrategy = "warp"` routes only the free OpenCode lane through a loopback WARP container (`open-sse/services/warpEgress.js`, HTTP/SOCKS on `127.0.0.1:9091`) instead of a remote proxy pool. The host route and every other provider keep their existing egress. The strategy is exposed as "Reconnect / WARP (new address)" in `NoAuthProxyCard`, only for `opencode`.
- On an egress refusal (403/429/5xx/network) the container is recreated for a new WARP registration and the request returns the existing 503 `rotation_in_progress` + `Retry-After`; direct replay stays disabled (`strictProxy: true`). Rotations are serialized and rate-limited to one per 15 s; concurrent refusals share the in-flight recreation.
- OpenCode Go and every other provider are untouched: no WARP, no pool bench, normal account fallback.

## Reliability

- Fixed the all-pools-benched wait: it now reports the real earliest bench expiry (24 h for `ip-limit`) instead of a fixed 30 s, and omits the misleading `pool>same-pool` `x-vansroute-rotation` header (`toPoolId` is null). The same fix covers a static pool whose eligible list is empty.
- `proxyRotationStrategy` now reaches `chatCore` proxy options, so connection metadata selects the `warp` mode.

## Tests

- New `tests/unit/warp-egress.test.js` (recreate, cooldown, concurrent lock) and `tests/unit/opencode-warp-rotation.test.js` (warp wait response, cooldown, all-benched header/wait regressions); auth scoping tests in `tests/unit/noauth-proxy-fallback.test.js`.
- `pnpm test`: **5597 passed**, 123 skipped, 1 todo. The 4 `codex-stt-*` failures reproduce on the unmodified tree (pre-existing); no new failures.
- Live black-box on the release candidate: `warp` request → 503 `rotation_in_progress` (`warp:local>warp:local`, `Retry-After: 2`) with a recreated container; immediate retry → cooldown wait 15 s without recreation; `ocg/*` → 200 on its account; static benched pool → 503 with `Retry-After: 86400` and no rotation header.
- Production build/deploy: atomic deploy activated and `/api/ready` returned 200.

## Limitations

- WARP egress was verified (`warp=on`, loopback-only listener) but OpenCode currently answers `429 FreeUsageLimitError` for every tested WARP address, as well as the host and relay egress. A successful free-lane 200 through WARP was not observed; the mode fails closed with the wait response until an address is accepted.

# v0.92.4 (2026-11-23)

Release train for the 0.92 line: the upstream v0.5.116/v0.5.119 sync, OpenCode free-lane egress rotation, the issue-port batch, and the follow-up audit. Production was already running 0.92.3; this version is the CI/CD release candidate.

## Features & Sync

- Upstream v0.5.116/v0.5.119 sync (55 of 69 commits): synthetic.new, SenseNova international, CommandCode live catalog, ClinePass quota, `thinking_levels`, Smart Router, Add All Active Models, proxy-pool filtering, Claude/Codex/model updates (details in 0.92.0).
- Proxy pools can import active HTTP/SOCKS5 entries from FreeProxyDB and VPSLab with protocol/count/filter validation and duplicate detection (`#157`).
- Standard provider pages can preview and select models before import (`#168`) and remove user-added models in bulk (`#169`); compatible pages keep per-model delete.
- OpenCode Go/free requests inline remote images as base64, normalize bare base64, and replace images that cannot be inlined with a placeholder instead of failing the whole request.

## Reliability & Compatibility

- Free OpenCode lane rotates egress on 403/429/5xx/network: benches the pool, returns 503 `rotation_in_progress` + `Retry-After`, never replays direct, fails closed on proxy failure, keeps 24h hard-ban / 60s transient TTL, returns 503 when every pool is benched, and lets combos pass the wait response through.
- OpenCode Go stays account-scoped: no pool rotation or benching; normal account fallback/retry; the inline-image quirk remains.
- CodeBuddy manually added access tokens are validated against the billing endpoint, so a valid token no longer reports "Provider test not supported" (`#161`).
- Antigravity MITM enforces the Gemini `items` predicate (`#163`) and preserves schema parameters whose names collide with blocked keywords (`format`, `title`, `default`).
- Database startup runs `PRAGMA quick_check` and fails closed on corruption instead of silently starting with an empty connection list; pre-migration backups remain (`#118`).
- Additional issue fixes: OpenCode session-id contract and UA floor (`#162`, `#164`), OpenCode catalog URL (`#166`), Cursor/Codex port (`#176`), API-key default-model crash (`#188`), Basic Chat answer (`#202`), compatible-provider import failure surfacing, and proxy-source prototype-key rejection.

## Validation

- Full suite: **5582 passed**, 123 skipped, 1 todo (`pnpm test`); the MiMo live repro is opt-in with `RUN_REAL=1` so required CI does not depend on a third-party free endpoint.
- `pnpm run test:server`: pass; `lint:undef` and `lint-reacthooks`: clean; production `pnpm build`: pass.
- Live smoke on 0.92.3: OpenCode Go inline image 200, Go text 200, free lane 503 `rotation_in_progress` with `Retry-After`.
- Release workflow was not run at authoring time because GitHub Actions is disabled for the repository; local gates above are the available evidence. Publish only after Actions is restored and the release PR check is green.

# v0.92.3 (2026-11-23)

## Changed

- Egress rotation is scoped to the **free `opencode` lane** again. OpenCode Go is account-based: 403/429/5xx keep the normal account fallback and retry policy, and never bench proxy pools or return `rotation_in_progress`. The inline-image quirk remains for Go.
- The free lane keeps the 503 wait response, no direct replay on 403, fail-closed proxy behavior, disabled same-egress 5xx retries, and the 24h/60s bench TTL.

# v0.92.2 (2026-11-23)

## Fixed

- **OpenCode Go** now uses the same egress-rotation policy as the free lane: 403/429/5xx/network failures bench the pool and return the 503 `rotation_in_progress` wait response. A separate executor previously bypassed rotation entirely.
- Removed the FreeTierError direct replay and the non-strict proxy fallback for OpenCode: a 403 or dead proxy can no longer leak the server IP, and same-egress 5xx retries are disabled.
- All-benched OpenCode pools now return 503 + `Retry-After` instead of a 404; the parsed rotation path keeps the 24h hard-ban / 60s transient TTL instead of falling back to the 5-minute default.
- Combos pass a member's rotation 503 through instead of burning the next member's pool.
- MITM schema scrubbing keeps parameters whose names collide with blocked keywords (`format`, `title`, `default`) and still removes the real keyword from the child schema.
- Model import surfaces compatible-provider write failures; bulk removal is limited to standard provider pages, shows its confirm label/loading, and selection is scoped per provider.
- Public proxy import rejects prototype keys as unknown sources; dead modal/export code removed and the proxy-pools page extracted to 999 lines.

# v0.92.1 (2026-11-23)

## Added

- **Proxy pools** can import active HTTP/SOCKS5 entries from FreeProxyDB and VPSLab, validated per source and deduped against existing pools (`#157`).
- Standard provider pages can **preview and select models before import** and **remove user-added models in bulk** with Select all / Remove (N) / Clear (`#168`, `#169`).

## Fixed

- **CodeBuddy** manually added access tokens are validated against the billing endpoint, so a valid token no longer reports "Provider test not supported" (`#161`).
- **Antigravity passthrough** enforces the Gemini `items` predicate only on array nodes, removing the `400 INVALID_ARGUMENT` for tool schemas that carried `items` on a non-array node (`#163`).

# v0.92.0 (2026-11-22)

Syncs the fork with upstream `decolua/9router` v0.5.116 and v0.5.119, plus the
carry-over ports that had usable prerequisites. 55 of 69 upstream commits were
applied; 9 code commits remain skipped for missing subsystems (ledger:
`.audit/sync-execution-0.92.0.md`).

## Added

- **synthetic.new** provider with `/v2/quotas` key validation and usage (`ebe398a9`, `402230ed`).
- **SenseNova international** (`token.sensenova.ai`) as a separate provider; reasoning aliases are lifted on passthrough streams (`14b27dc7`).
- **CommandCode live catalog** shared resolver, `/v1/models` resolver and provider model route (`fa73c938`).
- **ClinePass quota tracker** on the usage-limits dashboard (`5f925cf9`).
- **`thinking_levels`** on `/v1/models` and OpenCode effort variants (`7abc190d`).
- **Smart Router (System One)** combo strategy with strict/smart/per-turn policies and session stickiness (`f3f86fdd`).
- **Add All Active Models** resolves no-auth providers, aliases, custom and live catalogs (`69d51c0c`).
- **Proxy pool filter** (all/enabled/disabled) and shift-range selection scoped to visible rows (`12256f72`).
- Claude **Fable 5.2** / **Haiku 5.5**, Codex CLI `0.167.1`, GPT Image 2.6, xiaomi-tokenplan catalog (`8aef7480`, `10b0afa4`, `aaf9b65f`, `60a1b365`, `5e54377b`).

## Fixed

- **Dead keep-alive sockets**: capped keep-alive TTL, shared direct dispatcher and one-shot fresh-socket replay; executors force a fresh socket after 502/connect timeout (`963787f7`, `736be957`).
- **OpenCode Go** now targets `/inference/go/{openai,anthropic}/v1` instead of the retired `/zen/go/v1` (`7ef6df56`); free-lane overload 429s retry with backoff (`989b1eec`).
- **Kiro** never splices an unserved region into a service hostname (`333d249d`).
- **CodeBuddy Intl** keeps client system prompts and neutralizes broader CLI identity markers (`3ca04639`).
- **Headroom** preserves native Claude PDFs/tool history, CommandCode requests, and Gemini/Responses tool outputs (`792f4719`, `a440ef43`, `86adae35`).
- **DeepSeek thinking budget** passthrough on OpenAI-compatible nodes (`626a0684`); DashScope keeps Claude cache markers (`a61b5a6f`).
- **Codex image** OAuth generation, tool failures, 2.6 models and native edits (`783c9325`, `a6d3cdbf`, `896ef10c`, `85c91c4e`, `5bb041ed`).
- Claude CLI fingerprint resolves the published version (floor `2.1.322`) so new models are not rejected as `claude_code_version_too_old` (`43bc940e`, `f4f5f183`).
- Quota tracker catches Claude resets between auto-ping ticks (`ce1e0c3c`); fal keys validate through the model catalog (`0cf07ccf`); STT multipart uses undici `FormData` (`ec165e1c`).
- Provider list counts every declared auth mode and every enabled account (`512a7103`).

- OpenCode Go/free requests inline every image before dispatch (remote URL fetched to base64, bare base64 normalized to a data URL); the gateway rejects non-inline media with `unsupported_media`. Images that cannot be inlined (fetch failure, local path, non-image payload) are replaced with a text placeholder so a text turn in a session with old attachments no longer fails.
- OpenCode free-tier refusals (abusive-traffic 403 / free-usage 429 / 5xx / network) bench the current egress pool and return a 503 `rotation_in_progress` with `Retry-After`; the next request picks another pool through the fitness store (24h hard ban, 60s transient), adapting opencode-hop. Pools are never skipped silently: if every pool is benched the request fails closed instead of leaving from the server IP.
- Smart Router now obeys the per-key provider ACL, starts its deadline before credential waits, rejects missing/NaN confidence, and scopes sticky sessions per tenant.
- Transport never replays a non-idempotent POST after a lost response; relay/antigravity honour fresh-socket retries and evicted proxy dispatchers are closed.
- CodeBuddy rewrites only the CLI identity sentence, CommandCode reuses a stable session id and never caches an empty catalog, and provider/model stats no longer show contradictory connected/error badges.

## Changed

- `undici` stays on `^7.30.1`; `serverExternalPackages` keeps it external so dispatcher connect options survive bundling (`94f141dd`, `736be957`).
- CLI launcher skips machine-wide process scans; tray reports handshake failures instead of claiming success (`9506a59c`, `8650b046`).

## Skipped

- Requires absent subsystems: `f0938ea7` (lazy runtime), `64a23dc2`/`d7bb71ce` (DeepSeek PoW), `a76c2afc` (wreq-js), `201e81fb` (MiniMax lease), `0760c302` (muse-web), `97b2c545` (deepseek-web/zstd).
- Deliberate catalogue decision: `8a833631`/`f172c3c4` (Gemini 4 Argon; live probe returned 404).
- Already fixed in fork: `9ae6e147` (single `[DONE]`).
- Fork component differs: `850eb573` (custom model type modal).

# v0.91.90 (2026-10-31)

This release merges the remaining useful open pull requests and adds a
performance pass. v0.91.89 shipped the v0.5.112 sync; this release carries the
follow-ups that landed after it.

## Features

- **`/v1/systemone` endpoint** (PR #173): native System One decision requests
  through the same ACL path as the other handlers (`isProviderAllowed`,
  `isKindAllowed`, `isModelAllowed`, `isTrustedInternalRequest`), with
  `{accountId}`/`{model}` URL placeholders for Cloudflare-style endpoints and a
  `/systemone` rewrite. Adds the System One entry to the media-provider UI.
- **Gemini schema `items` fix** (PR #194): `ensureArrayItems` no longer
  misidentifies the `properties` map as an array when a tool parameter is named
  `items`; `prefixItems` is mapped to `items` and stripped.
- **Default model for compatible providers** (PR #198): the Add API Key dialog
  can carry an optional model id, persisted with the connection.

## Performance

- **Basic Chat no longer fires one model-discovery request per connection.**
  A 789-connection install produced 789 `/api/providers/:id/models` calls
  (~16 MB) on page load. The catalogue is now fetched once per provider.
  Lighthouse performance for `/dashboard/basic-chat`: **45 → 100**.
- Loading placeholders on the dashboard, providers, and combos pages reserve
  the space the loaded list needs.
- The quota view reserves its container height, and the translator step header
  reserves the loaded-character slot, removing layout shifts.
- Lighthouse desktop preset (authenticated), before → after:

| Page | Before | After |
|---|---|---|
| basic-chat | 45 | 100 |
| providers | 71 | 85 |
| quota | 44 | 76 |
| combos | 84 | 86 |
| endpoint | 85 | 85 |
| translator | 78 | 85 |
| usage | 93 | 88 |
| media/embedding | 79 | 88 |
| dashboard | 68 | 71 |

  The remaining gap is the simulated LCP of a client-fetched section heading;
  closing it needs server-rendered initial data, not a placeholder change.

## Tests

- Full suite: 483 test files, 5128 tests passed, 121 skipped, 1 todo
  (`CI=true pnpm test`, exit 0).
- `pnpm run lint` exit 0 (0 errors); `node scripts/lint-undef.cjs` and
  `node scripts/lint-reacthooks.cjs` clean.
- `SKIP_PREBUILD_LINT=1 pnpm build` exit 0 on the merged tree; CI `Validate`
  rebuilt the same tree for PR #199 and #200.

# v0.91.89 (2026-10-30)

This release adds the hybrid feature pass on top of the v0.5.112 sync. The
v0.91.88 release was prepared and merged but never tagged, so its content ships
here: 49 upstream commits adopted, 21 deferred with a recorded reason in
`.audit/sync-ledger-0.5.104-0.5.112.md`, and every commit in the range is
accounted for. Fork-owned behavior is unchanged: per-key ACL, multiple
connections per node, quota latest-wins/provider scoping, Proxy Fitness, and the
Vercel/Cloudflare relay deploy modals.

## Features

- **Combo search** by combo name and member model id, with a filtered
  select-all so bulk actions only touch visible rows.
- **Pi per-model caps**: context-window and max-output selectors, validated
  before write, with hand-set values preserved across Apply.
- **Antigravity tier resolution** from the client's reasoning effort, suffix or
  token budget; the fork keeps its probed `gemini-3.8-flash-tiered` wire ids.
- **Quota table**: honours provider-reported remaining percentages and shows an
  explicit empty-window message; adds a dedicated CommandCode
  `/alpha/whoami?limits=1` connection probe. (The CommandCode usage service is
  not wired in this fork, so only the shared table improvements and the probe
  apply.)
- **Ollama Cloud balance**: `/api/balance` session (5h), weekly (7d), allowance
  and purchased-credit rows when `/api/usage` no longer reports limits.
- **Ollama System One** decision models (`clef`, `clef-flash`) on Cloud and
  Local, with the saved host joined to the registry path.
- **Ollama embedding** adapter and model catalog.
- **Ollama Local TTS** (Phonon) with per-model voice/format handling.
- **Codex OAuth STT**: `cx/transcribe` through the fixed ChatGPT endpoint, with
  ffmpeg audio conversion in the runtime image.
- **RTK custom system prompt**: a user-authored instruction appended
  independently of Caveman and Ponytail, with its own toggle and textarea.
- **Combo empty-content fall-through**: a streaming member that returns 200 but
  never emits content falls through to the next member instead of delivering an
  empty answer.
- **Monaco 0.57.0** pinned in the shared loader so the dashboard fetches the
  patched build (DOMPurify 3.4.15) instead of the 0.55.1 CDN copy.

## Reliability & Compatibility

- The sync carries the v0.5.104 → v0.5.112 provider and translator fixes:
  SenseNova, Runcrate, Nace Drex, Kimi K3.1 Pro, GPT-6.1 Terra, Kiro model-id
  normalization, CodeBuddy headers/backoff, Gemini protobuf predicates, tool-call
  id repair, NUL stripping, undici 7.30.1, and Node 22.23.4.
- The Codex STT handler keeps the fork's ACL checks (`isProviderAllowed`,
  `isKindAllowed`, `isTrustedInternalRequest`) and the per-connection base URL
  override for every other STT provider.
- The combo peek keeps the fork's per-model timeout race and request-scoped 4xx
  fall-through.
- `Dockerfile` keeps the fork entrypoint, Tailscale capabilities and migration
  helper; only `ffmpeg` was added to the runtime packages.

## Release Infrastructure

- `publish-npm` treats npm's staged-publish window as accepted-but-not-yet
  visible: a conflict is accepted only when it names the exact release version,
  then integrity verification continues for 20 minutes inside a 35-minute job.
  Any other version or error stays fatal. Documented in `.agent/cicd.md` with
  the v0.91.87 evidence.

## Tests

- Full suite: 481 test files, 5115 tests passed, 121 skipped, 1 todo
  (`CI=true pnpm test`, exit 0). Codex STT transport tests ran with a static
  ffmpeg 7.0.2 in `PATH`.
- `pnpm run lint` exit 0 (0 errors); `node scripts/lint-undef.cjs` and
  `node scripts/lint-reacthooks.cjs` clean.
- Production build: `SKIP_PREBUILD_LINT=1 pnpm build` exit 0, `✅ build
  complete`, `.next/standalone/server.js` emitted.
- New coverage: Pi caps (`cli-tools-generic-settings`), Antigravity tiers
  (`gemini-38-integration`), Ollama balance/System One/embedding/TTS, Codex OAuth
  STT, combo empty-content fall-through, and Monaco pinning.

# v0.91.88 (2026-10-30)

This release syncs the fork with upstream `decolua/9router` v0.5.104 → v0.5.112
and finishes the provider batch that the sync introduced. 36 upstream commits
are adopted and 34 are deferred with a recorded reason in
`.audit/sync-ledger-0.5.104-0.5.112.md`; every upstream commit in the range is
accounted for. Fork-owned behavior is unchanged: per-key ACL, multiple
connections per node, quota latest-wins/provider scoping, Proxy Fitness, and the
Vercel/Cloudflare relay deploy modals.

## Features

- **SenseNova** provider (`p163`) with its LLM and image lanes.
- **Runcrate** provider (`p164`).
- **Nace Drex** provider in the System One lane (`p165`); a saved host is joined
  with the registry `path` instead of replacing it.
- **Kimi K3.1 Pro** on CommandCode and OpenCode Go.
- **GPT-6.1 Terra** on Codex.
- Gemini and MITM image paths accept reference-image inputs (#4981).
- Codex image generation skips ChatGPT Free accounts, uses a Go-compatible main
  model, and drives `image_generation` from `gpt-6-sol`.

## Reliability & Compatibility

- Kiro: Anthropic model ids are normalized onto Kiro upstream aliases again;
  `normalizeKiroUpstreamModelId` is restored for the Kiro test suite.
- Thinking: a transport can declare its thinking shape, and OpenCode Go
  `/responses` nests reasoning instead of flattening it.
- CodeBuddy: back off blocked international connections, share the channel
  request id on international requests, and send the plugin request/conversation
  id headers.
- Combos: advance to the next model when credits run out or a request-scoped 4xx
  is returned instead of ending the combo.
- Capabilities: Grok 4.7 500k context, refreshed Copilot fallback catalog,
  `reasoning_effort` for `glm-5.3-flash-free`, `low|high|max` for OpenCode zen
  `deepseek-v4.1-flash`, a 330k cap for `oc/deepseek-v4.1-flash-free`, the
  upstream DeepSeek model id, `effort: max` for GPT-5.6/GPT-6 on OpenAI
  Compatible nodes, adaptive thinking for Claude Haiku 5.5, and Claude 5.5
  thinking rules for Copilot's dotted model ids.
- Security: undici 7.30.1; the headroom server binds to loopback.
- OpenAI: `max_tokens` is renamed to `max_completion_tokens` where required.
- Search: the model-match regex state is reset between matches.
- Database: NUL bytes are stripped from bound strings before SQLite writes.
- Streaming: missing tool-call ids are filled and renamed tool names restored
  (#4992, #4986); SSE errors in a non-streaming response are rejected.
- Translators: `image_url` parts inside tool messages become Claude images;
  Gemini protobuf type predicates are enforced on schema items and properties;
  NVIDIA reasoning aliases are normalized for NIM.
- Bulk add: `LLM|id|secret` is treated as an opaque token, not `name|key`.
- Fallback: credit errors are classified as account-scoped.
- Docker: Node 22.23.4 patches the October 2026 security CVEs.

## Release Infrastructure

- `publish-npm` now treats npm's staged-publish window as accepted-but-not-yet
  visible. A publish that returns success while the version stays out of the
  packument no longer fails the release, and a retry that gets
  `E409 Cannot publish over previously staged version` for the exact release
  version continues to integrity verification instead of failing. Any other
  version or error stays fatal. The visibility wait is 20 minutes inside a
  35-minute job.
- Documented the rule in `.agent/cicd.md` with the v0.91.87 evidence: npm
  `0.91.87` eventually became public, but its GHCR tag and GitHub Release were
  never created because `publish-npm` failed at the 15-minute mark.
- `pnpm-lock.yaml` now matches the `undici` `^7.30.1` security bump, so every
  `--frozen-lockfile` CI job installs the patched release instead of failing at
  install time.
- The custom-logic label no longer lists ZCode; the sync skill and verifier now
  separate fork-owned behavior, presentation/deployment config, and upstream
  features.

## Tests

- Full suite: 470 test files, 4975 tests passed, 121 skipped, 1 todo
  (`CI=true pnpm test`, exit 0).
- `pnpm run lint` exit 0 (0 errors); `node scripts/lint-undef.cjs` and
  `node scripts/lint-reacthooks.cjs` clean.
- Production build: `SKIP_PREBUILD_LINT=1 pnpm build` exit 0, `✅ build
  complete`, `.next/standalone/server.js` emitted.
- `tests/unit/release-hardening.test.js` passes with the new publish-npm
  handling.
- The codex-image plan-gate mock now provides the ACL helpers the synced image
  handler imports.

# v0.91.87 (2026-10-29)

v0.91.86 moved the build into a separate staging package to keep the public
package clean, but GitHub creates that package with the repository's public
visibility and exposes no API to change it. This release removes the staging
package entirely: the build pushes the multi-arch index to the public package
by digest only, and promotion attaches the version tag and `latest` to that
same digest.

## Release engineering

- The build no longer pushes a tag. `docker/build-push-action` publishes the
  index with `push-by-digest=true`; the `promote-ghcr` job tags that exact
  digest as `X.Y.Z` and `latest`. An unverified image therefore never carries
  a user-facing tag, and the package contains no `staging`,
  `sha256-<digest>` or `release-*` tag.
- The attestation remains in GitHub's attestation store
  (`push-to-registry: false`) and is verified with `gh attestation verify`;
  the image index keeps the Buildx provenance and SBOM. Verified for v0.91.86:
  one attestation, subject `ghcr.io/vanszs/vansrouter`, digest matching the
  published image.
- The `ghcr.io/vanszs/vansrouter-staging` package from v0.91.86 was removed;
  the public v0.91.86 image is unaffected.

## Tests

- `tests/unit/release-hardening.test.js` pins the digest-only build
  (`push-by-digest=true`), same-repository promotion
  (`${GHCR_IMAGE}@${STAGING_DIGEST}`), and the absence of a staging package.
- Full suite: 445 test files, 4733 tests passed, 121 skipped, 1 todo
  (`CI=true pnpm test`, exit 0).
- `pnpm run lint` exit 0 (0 errors); `node scripts/lint-undef.cjs` and
  `node scripts/lint-reacthooks.cjs` clean.
- Production build: `SKIP_PREBUILD_LINT=1 pnpm build` exit 0, `✅ build
  complete`, `.next/standalone/server.js` emitted.

# v0.91.86 (2026-10-29)

v0.91.85 stopped the per-run tag leak by pushing every build to a single
`ghcr.io/vanszs/vansrouter:staging` tag. That fixed tag growth but left a
mutable tag in the public package, and the `sha256-<digest>` attestation
version sorted ahead of the release: the GitHub package page labelled the
attestation "Latest" and its default pull command fetched the attestation
instead of the image. This release moves the build out of the public package.

## Release engineering

- Builds now push to the separate, private package
  `ghcr.io/vanszs/vansrouter-staging` under its fixed `staging` tag. All
  verification still reads the Buildx digest, and promotion copies that exact
  digest into `ghcr.io/vanszs/vansrouter` as the version tag and `latest`. The
  public package therefore contains released images only: no `staging` tag and
  no attestation tag are visible to users.
- The image attestation is stored by GitHub (`push-to-registry: false`)
  instead of being pushed as a public `sha256-<digest>` tag. `gh attestation
  verify` reads it from GitHub's attestation store; verified against v0.91.85
  after its registry attestation tags were removed. The image index still
  embeds the Buildx provenance and SBOM.
- Cross-repository promotion was verified before this release: copying the
  multi-arch index from the staging package to the public package preserves
  the digest (`sha256:b606b855…` for v0.91.81), so promotion still compares a
  single digest end to end.
- The staging package is internal and may be pruned; the public package is
  never pruned per version.

## Tests

- `tests/unit/release-hardening.test.js` pins the new contract: the build tags
  the staging package, promotion reads
  `${GHCR_STAGING_IMAGE}@${STAGING_DIGEST}`, and the attestation is not pushed
  to the registry.
- Full suite: 445 test files, 4733 tests passed, 121 skipped, 1 todo
  (`CI=true pnpm test`, exit 0).
- `pnpm run lint` exit 0 (0 errors); `node scripts/lint-undef.cjs` and
  `node scripts/lint-reacthooks.cjs` clean.
- Production build: `SKIP_PREBUILD_LINT=1 pnpm build` exit 0, `✅ build
  complete`, `.next/standalone/server.js` emitted.

# v0.91.85 (2026-10-29)

Version numbers 0.91.82, 0.91.83 and 0.91.84 were never tagged and never
released; this release follows v0.91.81 directly. The date gap is real, the
version gap is not: nothing was published under those numbers.

## Fixed

- **Provider limits could show the wrong provider.** A quota refresh started
  before a filter change could resolve after it and overwrite the filtered
  list, so selecting Antigravity and refreshing sometimes rendered Codex rows
  while the filter still said Antigravity. Connection fetches are now
  latest-wins, `initializeData` is cancelled on effect cleanup, `refreshAll` is
  guarded by a ref, and the rendered rows are scoped to the active provider as
  a final invariant. The dashboard also follows URL provider changes after
  mount and marks connection/quota reads `no-store`. Reproduced with a delayed
  unfiltered response; a regression test covers the tracker and the scoping.
- **Non-streaming Claude responses named the wrong model.** The provider →
  OpenAI pivot → Claude path passed `openaiBody.model`, so a client asking for
  one model could get a response that named another (or none). The requested
  model is now threaded through `translateNonStreamingResponse`.
- **Claude non-streaming conversion alignment.** OpenAI finish reasons are
  mapped through `fromOpenAIFinish`, so forced SSE → JSON Claude clients get
  `max_tokens` instead of an invalid `length`. The OpenAI → Claude completion
  converter lives in `translator/concerns` and returns the client shape.
  `context_management` is stripped for non-Anthropic Claude transports, which
  rejected it with a 400. Blank thinking blocks are dropped while
  `redacted_thinking` is preserved.
- **Vercel and Cloudflare relay deploy modals crashed the proxy-pools page**
  (issue #185). `RelayDeployModal` read `tokenSteps.length` unconditionally
  although only the Deno and Netlify call sites pass the prop, and PropTypes
  already marked it optional; the component now defaults it to `[]`. The
  Vercel and Cloudflare modals render again, and the token-steps section stays
  hidden for an empty pool.
- **CodeBuddy Intl rejected every request with HTTP 400 code 11128**
  ("conversation id missing"). The intl gateway now requires the
  `X-Conversation-*` header family the official IDE sends on every turn, so
  `CodeBuddyIntlExecutor` derives a stable RFC-4122-v5-shaped conversation id
  from the client's session key (falling back to the opening user message,
  then a random UUID) and adds fresh request and message ids. Verified A/B
  against the live upstream: same credentials and body, headers absent →
  11128, headers present → 200 SSE. `codebuddy-cn` is not gated yet and is
  unchanged.

## Release engineering

- **npm publish no longer fails its own verification.** The registry accepts a
  publish before the version is readable; v0.91.81's post-publish check failed
  after 12 attempts × 5 s even though the version appeared about nine minutes
  later with the expected integrity. The verify loop now polls 60 times at
  15 s (bounded at ~15 minutes), the job timeout is 25 minutes so the wait
  cannot outlive it, and a version that lands between the lookup and the
  publish call (`403 previously published versions`) is settled by matching
  the integrity instead of failing a release that did publish.
- **GHCR stops accumulating one orphan tag per release.** The build pushed a
  unique `release-<run_id>-<run_attempt>` staging tag, but nothing reads the
  staging tag by name — manifest verification, SQLite inspection, both
  platform smoke tests and digest promotion all use the Buildx digest, and the
  `release` concurrency group serializes runs. The staging image is now pushed
  under the single fixed tag `ghcr.io/vanszs/vansrouter:staging`, and the
  invariant is recorded in `.agent/cicd.md`.

## Tests

- Full suite: 445 test files, 4733 tests passed, 121 skipped, 1 todo
  (`CI=true pnpm test`, exit 0).
- New regression tests: quota latest-wins tracker and provider scoping (4),
  Claude non-streaming model echo, Claude context-management/empty-thinking
  handling, CodeBuddy Intl conversation headers (5 cases), the
  proxy-pools modal with omitted/populated/empty `tokenSteps`, and the npm
  visibility window in the release workflow contract.
- `pnpm run lint` exit 0 (0 errors); `node scripts/lint-undef.cjs` and
  `node scripts/lint-reacthooks.cjs` clean.
- Production build: `SKIP_PREBUILD_LINT=1 pnpm build` exit 0, `✅ build
  complete`, `.next/standalone/server.js` emitted.

## Known follow-ups

- The 20 per-run `release-*` tags that GHCR accumulated before this fix are
  still present. Removing them needs a token with `read:packages` and
  `delete:packages` and must be done **per tag, never per package version**:
  `0.91.81`, `latest` and `release-39924972292-1` share one digest, so deleting
  the version would destroy a real release. This fix stops the growth; it does
  not clean the backlog.

# v0.91.81 (2026-10-23)

The `v0.91.80` tag points at a commit on `main`, but that tag never produced a
release: its Release workflow failed in `build-and-verify-ghcr`, so `publish-npm`
and `promote-ghcr` were skipped and nothing reached npm or the promoted GHCR
tags. Release tags are immutable here, so the fix ships as 0.91.81.

## Fixed

- The arm64 container smoke test no longer fails a correct multi-platform image
  on hosts that use Docker's containerd image store. Between v0.91.61 and this
  release the `ubuntu-latest` runner moved from Docker 28.0.4 with `overlay2` to
  Docker 29.4.2 with the containerd snapshotter, where `docker image inspect
  --format '{{.Os}}/{{.Architecture}}'` reports an empty platform for a pulled
  index. The guard read that as `reports platform /, expected linux/arm64` and
  failed the job. An unattributable platform is now treated as unknown rather
  than as a mismatch, and such an image is never removed; a known, different
  platform is still rejected.
- The smoke test now asserts the architecture the container actually runs
  (`node -p process.arch`, mapped from Docker's architecture name), so an index
  that cannot be attributed is still proven to serve the requested platform
  rather than merely existing in a manifest.

## Tests

- Full suite: 439 test files, 4699 tests passed, 121 skipped, 1 todo
  (`CI=true pnpm test`, exit 0).
- Three new unit tests pin the store-independence: an unattributable index is
  pulled without being removed, a known different platform still fails, and the
  runtime check accepts `x64` for `linux/amd64` and rejects a mismatch.
- `pnpm run lint` exit 0 (0 errors); `node scripts/lint-undef.cjs` clean.

# v0.91.80 (2026-10-22)

88 commits over the v0.91.61 tag: an upstream sync of decolua/9router across the
v0.5.95, v0.5.99 and v0.5.104 releases, cherry-picked commit by commit onto this
fork, followed by a repair pass over the conflicts the cherry-picks left behind,
a decomposition of the three files the sync pushed past 1k lines, and the dead
config and dependencies a repo-wide audit found. Every upstream commit in the
range is either adopted or listed under "Skipped" with its reason; the
per-commit mapping is in `.audit/sync-ledger-0.5.99-0.5.104.md`. No push and no
tag yet — this entry is the release candidate.

## Features

- **CodeBuddy CN**: the catalogue now mirrors the gateway's 2026-09-30
  product-config payload. The published list is the contract, so a model the
  server no longer lists is dropped even where the chat endpoint still answers
  it.
- **AWS Bedrock**: new `bedrock` and `bedrock-xai` providers with static-key and
  AWS SSO profile credential modes, a hand-rolled SigV4 signer on node:crypto,
  and region/profile validation before the values are used. The AWS
  EventStream framing is now one shared implementation, so a bounds or CRC fix
  cannot land in only one of Bedrock and Kiro.
- **Hermes**: per-profile configuration across the API, the dashboard card and
  the CLI, plus speech-to-text wired through 9router's
  `/v1/audio/transcriptions`.
- **MiniMax Code (mcode)**: new provider with its own executor, OAuth login
  (`minimax-code` and `minimax-code-global`), live catalogue filter, usage
  tracker, and the `x-api-key` / `X-Mavis-*` header profile the upstream
  requires (`85bc33cea`).
- **Claude Opus 5.5**: the model is listed for the claude provider again and
  the capability table carries the opus-5-5 and sonnet-5-5 tier entries with
  `thinkingCanDisable:false` and `forcedToolChoice:false`, so the picker stops
  offering a "none" level for a model that is always on (`a07ed95be`).
- **Antigravity**: the model catalogue is refreshed — the 3.6 tiered ids, the
  Gemini 3.1 Pro High mapping, and the Claude Sonnet 5.5 / Opus 5.5 tiered
  variants with their effort suffixes; the retired 3.5 and 3-flash models are
  dropped; the MITM default moves to `gemini-3.8-flash-medium`
  (`24034f69c`, `a07ed95be`).
- **Cursor**: IDE quota via the Cursor DashboardService (spend and request
  buckets), "Auto (Server Picks)" resolves to the account's default agent
  model, and long sessions that come back with an empty AgentService turn are
  retried with the tail of the conversation instead of surfacing an empty
  answer (`3ef4d8e3`, `f6c26d8ea`, `e7f41c13`).
- **Quota auto-ping**: the ping schedule is anchored at fixed local times
  instead of drifting with the reset window, and the reactive ("on reset") and
  scheduled modes are unified in one place — the connection row tooltip now
  names the modes that are actually active (`be51142b4`, `28d40159`).
- **Model picker**: regex and negation search, batch select, and provider
  filtering in the model selection modal (`da1756a8`).
- **CodeBuddy CN**: the catalogue follows the gateway's 2026-09-30
  product-config payload — the published list is the contract, so models the
  server no longer lists are removed even where the chat endpoint still
  answers them (`63de82b8e`).
- **Netlify relay proxy pool**: a Netlify relay pool type, with the deploy
  endpoint and the relay helper (`4fa46034a`).
- **CLI**: `9router connect` takes its model list from the server and
  `9router show` prints what the local tools are currently configured with
  (`8a90d3c9d`).
- **9Remote**: the sidebar item opens the 9Remote website directly instead of
  a promo modal (`2d94d3ab`).
- **Nous Research**: the OAuth provider and free-tier models are live
  (`165f9b90`).

## Reliability & Compatibility

- **Provider model catalogue**: the per-provider models route now uses the
  registry's `modelsFetcher.url` when the provider declares one. Deriving the
  URL from the chat base pointed the OpenCode Free lane at
  `https://opencode.ai/models` — a 404 — while its catalogue lives at
  `https://opencode.ai/zen/v1/models` (issue #166).
- **Gemini tool schemas**: a schema node that carried `items` without being an
  array took the whole request down with a 400, "field predicate failed:
  $type == Type.ARRAY" (issue #163). The sanitiser now drops `items` from a
  node that is not an array, and types a node that carries `items` but no type
  as an array.
- **Hermes**: the route keeps this fork's validation of the role name, the
  model and the base URL before it writes the config file, and the new
  speech-to-text model is validated the same way — upstream's version of the
  route has neither.
- **OpenCode Free**: the free lane is pinned to the eight models the upstream
  actually serves, each with a real capability entry (without one,
  `getCapabilitiesForModel()` falls through to the default, which reports
  `reasoning:false` and strips the client's `reasoning_effort` — issue #2690).
  The stale ids that the live catalogue no longer serves are filtered out of
  the model gate, the discovery path and the suggested-models list. The client
  fingerprint moves to the current `opencode/latest/<version>/cli` form, the
  provider thinking mode is expressed as `reasoning_effort` (the lane rejects
  an Anthropic thinking block), and a 403 FreeTierError from a relay or a
  proxy pool is replayed once over a different egress — with `strictProxy` still
  winning, so a request that must not leave the configured route is never
  replayed over a direct connection. `space-bunny-free` is gone: the upstream
  answers 410 and names `minimax-m3.1-flash-free` as its replacement.
- **Muse**: a Responses-only model requested by an OpenAI client is routed to
  the transport its body was translated for, and the strict Responses API gets
  the nested `reasoning: {effort, summary}` shape it demands instead of a
  top-level `reasoning_effort` (`b00ba1aa4`).
- **Thinking suffix**: `getModelUpstreamId` keeps the `(level)` suffix so
  `applyThinking` can see the requested effort, and `chatCore` strips it again
  before the model id goes on the wire (`a74c7020`).
- **Compatible nodes**: the API dialect of an OpenAI-compatible node is
  resolved from its stored `apiType` first and from the provider id second, so
  a node whose type was edited after creation now reaches the endpoint it was
  configured for — and the Nous attribution check looks at the same URL the
  request is sent to (`44b7c1dd`).
- **Combo**: a seat that answers HTTP 200 with neither content, tool calls nor
  reasoning is not treated as a success; the combo falls through to the next
  member instead of handing the caller an empty answer (`8f4e3800`).
- **Headroom**: the phantom-savings warning needs both the body size and the
  message size to have shrunk, so a body that shrank because the tool schemas
  were stripped is not reported as a compression win (`db81a8c9`).
- **Codex**: the retired gpt-5.5 is dropped from the registry, from the image
  generator and from the quota auto-ping, so a probe cannot target a model the
  backend no longer serves (`7878f53b`).
- **GitHub embeddings**: the Copilot embeddings move to
  `api.githubcopilot.com/embeddings` with the Copilot request headers, and the
  advertised model changes to the one that lane serves (`51a1827e`).
- **Antigravity**: the IDE fingerprint moves to 2.22.0, the model-catalog
  request keeps the client's own identity so newer releases see current models
  (upstream #3414), and the daily IDE cloudcode host is listed once
  (`cff2b1d9`, `f68d2f5e`).
- **CodeBuddy thinking levels**: the `codebuddy-intl` DeepSeek entry sits
  above the unqualified `*deepseek-v4.*` glob again, so the intl models get
  the gateway's own level set instead of the generic one (`ba72b046`).
- **Usage stats**: the live-history branch falls back to `input_tokens` and the
  persisted `promptTokens` column, and the API key is trimmed before the
  lookup so a whitespace variant resolves to the same key — the grouping key
  stays the masked key, so no raw key reaches the response payload
  (`813a0121`).
- **Nous**: API-key requests through a compatible connection carry the
  neutral attribution tags the portal requires, without putting the credential
  in the tags (`90f89471`).
- **Qoder**: the add-on (free-credit promo) bucket, the never-expires sentinel
  and the "see details" link are rendered in the usage page's own table
  layout (`b2aaf83b`).

## Frontend & Accessibility

- **Mobile layouts**: the endpoint key row wraps a long key instead of
  overflowing, the provider model chips go full width on a narrow viewport, and
  the cli-tools model input and its select button share a row
  (`eea082157`).
- **Proxy dropdown and tooltips**: both render through a portal with fixed
  viewport positioning, so the scrollable connections list can no longer clip
  them (`d95bb8ea`).
- **Claude PDF input**: the current Claude families advertise PDF input, so a
  PDF attachment is no longer dropped before it reaches the upstream
  (`f5f88039`).
- **Relay deploy modals**: the four "deploy a relay to an edge provider"
  dialogs (Vercel, Cloudflare, Deno, Netlify) share one component instead of
  four copies of the same form, and the Netlify dialog the sync added is
  reachable from the menu item that opens it.

## Changed

- **Dead config**: `cacheTTLMs` and `freeMonthlyQuota` were declared in 12
  search provider entries each and read nowhere in the tree. Removed.
- **Dead dependencies**: `@next/third-parties` was a direct dependency of both
  the app and the CLI app with nothing importing it since the GoogleAnalytics
  import was dropped as YAGNI. `postcss` was a direct devDependency of both
  manifests although the Tailwind PostCSS plugin ships its own and Next
  resolves it from its own dependency tree. Both removed.

## Tests

- Full suite: 439 test files, 4696 tests passed, 121 skipped, 1 todo
  (`CI=true pnpm test`, exit 0 — the hook timeout the suite needs is already
  configured in tests/vitest.config.js, so no CLI flag is required).
- `tests/unit/cli-connect.test.js` pins `XDG_CONFIG_HOME` in its `connect
  run()` block. The crush writer honours that variable, so on a runner that
  exports it the config was written outside the mocked home and the suite went
  red on CI while passing locally, where the variable is unset.
- `pnpm run lint` exit 0 (0 errors); `node scripts/lint-undef.cjs` clean; the
  project's react-hooks regression guard reports zero errors.
- `pnpm run build` exit 0 — "Compiled successfully", 0 "Attempted import
  error" lines.
- Local atomic deploy: `node scripts/deploy-atomic.cjs` exit 0, release
  `2026-10-22T06-05-31-834Z-946885` activated. After the deploy:
  `GET /api/health` -> `{"ok":true}`, `GET /api/ready` -> `{"ok":true,
  "database":"ready"}`, `GET /api/version` -> `0.91.80`, build id
  `2WdtM76Hd1LGYvKXtb5c1`.
- Live API-key request through the OpenCode Free lane: all seven curated free
  models complete a real tool round-trip against the deployed release — a
  `get_weather` tool is called with the right arguments, the tool result is
  submitted back, and the model answers using it. `GET /v1/models` lists
  exactly those seven.
- The curated free list is the set that actually answers, not the set the
  upstream catalogue publishes. The catalogue lists ten `*-free` ids;
  `flint-40b-free` answers 503, `jev-1.13-free` is a decision model on the
  SystemOne endpoint (400 "Model does not support this protocol") and
  `longcat-2.5-preview-free` answers 402 — so the chat list is seven models
  and `jev-1.13-free` is declared with `kind: "systemone"`.
- New coverage: the Cursor KV ack round-trip, the Muse Responses wire, the
  MiniMax Code provider and usage, the Netlify relay, the model picker search
  filter and the deactivated-provider rendering, the Qoder add-on buckets, the
  provider catalogue URL (issue #166), the Gemini non-array `items` schema
  (issue #163), the thinking-suffix wire invariant, and golden url/header
  snapshots for the new providers.

## Skipped

These upstream changes were **not** adopted, with the reason recorded:

- **Per-API-key access control** (`d8c585fb7`) and **per-key token quotas**
  (`2aa9307f5`): they touch the protected ACL files
  (`src/sse/handlers/chat.js`, `src/app/api/v1/models/route.js`) and the fork
  already has its own per-key ACL (`allowedProviders` / `allowedCombos` /
  `allowedKinds`). Upstream reverted both commits itself in `6ed88685`.
- **The OpenCode lane changes** (`ef4679df`, `e964e4826`, `59e9b5264`,
  `5bdcd5e7`, `c86443689`): `ef4679df` is already covered by the fork's own
  `4f5bb8d93`, which additionally encodes the request id, splits the id cache
  so request churn cannot evict a live session id, and covers the
  `opencode-zen` lane through the same executor. The rest are out of scope for
  this pass. `5bdcd5e7` is additionally contradicted by the live probe kept in
  `.audit/probe-opencode-zen-2026-10-17.txt` — `/zen/v1` does not reject
  everything for this fork's client shape, so the premise the commit is based
  on does not hold here.
- **The OpenCode Free Muse Spark entries** (`acb5c34c`): the Free-lane Muse
  Spark models were deliberately removed from this fork, so only the Meta
  provider half of the change is taken.
- The upstream changelog-only commits (`3c48d275`, `87a74e1bd`): this fork
  writes its own entries in its own style.

The per-commit mapping, including the fork fixes and the decompositions this
sync forced, is in `.audit/sync-ledger-0.5.99-0.5.104.md`.
## Features

- **Codex**: GPT-6.1 Sol with its own 272k capability entry, 1M-context variants
  for GPT-6 and GPT-5.6, and a refreshed CLI identity (0.154.0 → 0.159.0) so
  OpenAI stops rejecting it on connected ChatGPT accounts; the responses-lite
  transport accepts the full low..max effort ladder.
- **Claude**: Sonnet 5.5 added to the registry and capabilities, resolving
  Sonnet 5.x to adaptive thinking; the spoofed CLI version moves to 2.1.280 and
  Kiro adds the claude-opus-5.5 models.
- **Muse**: new Meta Muse provider with OAuth login, model catalog, and pricing.
- **v1m**: new v1m System One provider, wired end to end (registry, models,
  OAuth modal).
- **GLM**: Z.ai OAuth login for GLM Coding as a dual-auth path while keeping the
  fork's ZCode keychain flow.
- **CLI**: new `connect` command pairs the CLI with a remote 9router server and
  installs its tools (`cli/src/cli/commands/connect.js`, `connectTools.js`).
- **Providers**: per-provider custom header overrides editable from the dashboard
  (`CustomConfigCard`, `/api/providers/[id]/overrides`).
- **Agnes**: 2.5/3.0 model ids seeded in the registry.
- **Capabilities**: publish real GPT-6/GPT-5.4+ context windows and combo token
  limits; the stale `*gpt-5*` pattern no longer shadows GPT-5.4+ and the dead
  gpt-5.6-luna entry is dropped.
- **Usage**: the `?provider=` URL param syncs with the provider filter for
  bookmarkable deep links (#4395).
- **Hive**: new Hive AI provider (aliases `hive`, `hive-ai`), self-hosted
  OpenAI-compatible LLMs that rewrite short ids to full upstream names, plus a
  generic connection-probe fix.
- **Aggregators**: four OpenAI-compatible aggregator providers (agnes, atria,
  bai, dahl) with catalogue validation and golden url/header snapshots.
- **TinyFish**: new search-and-fetch provider, with the fork's SSRF guard
  restored on the search path.
- **Gemini STT**: live-API-only Gemini models dispatch over the Live WebSocket
  transport instead of being rejected as unsupported (#4006).
- **CLI tools**: the Codex card manages `~/.codex/<alias>.config.toml` model
  profiles; Hermes gains multi-role model config (delegation + auxiliary slots)
  via `/api/cli-tools/hermes-settings`.
- **Free tiers**: catalogue grouped by provider with refresh cadence, surfaced on
  the usage page, plus show/redeem free-limit resets for Claude accounts.
- **Claude translator**: thinking text is returned to OpenAI-format clients;
  `x-claude-code-session-id` is forwarded on OAuth requests; client
  `anthropic-beta` flags merge into the pinned per-provider set and upstream
  retry/rate-limit headers forward to the client.
- **opencode-go**: complete 40-model Go catalog with auto-fetch and
  family-endpoint regex, plus the seven models upstream serves but the registry
  omitted (#4357).
- **Dashboard performance**: the three recharts usage charts are gated behind an
  IntersectionObserver so `recharts` and `@xyflow/react` (~721 KB) stay off the
  `/dashboard/usage` initial request graph and load only when scrolled into view;
  the eager idle preload that defeated the gate is removed, dynamic imports carry
  sized skeletons, and `requestDetails` rows are bounded by a UTF-8 byte cap
  (bad stored values fall back to 5 KB instead of clamping up to 64 KB).

## Fixes

- **Codex**: stop refresh-token reuse on auto-ping that logged accounts out;
  preserve hosted web search on GPT-6 Sol/Luna; remove ghost models, add
  gpt-daybreak/reserve, and route gpt-5.x/6.x bare slugs to codex (#4418).
- **CLI tools**: `resolveApiKey` writes the first active dashboard API key
  instead of the `sk_9router` placeholder (#4399); Codex settings apply
  refreshes the status it just wrote; the omp provider regex stops at sibling
  indentation; Pi config parses as JSONC; the VansRoute provider key is written
  with legacy migration; an expired Cursor JWT is rejected in the connection
  test.
- **Responses**: wait for real usage before emitting `response.completed` and
  bound the deferred completion wait with a 3s watchdog; `response.completed`
  carries every streamed output item, emission-ordered and deduped by item id
  (#4307).
- **Claude**: keep a trailing user turn so cleanup never yields assistant
  prefill; preserve intentional prefill from non-messages[] source formats; cache
  a tool loop's final tool results at a 4th cache breakpoint; keep user turns
  whose only block is `container_upload`.
- **Gemini/Antigravity**: strip non-standard tool-schema keywords (`errorMessage`,
  `x-errorMessage`, `x-taplo`, `min/maxProperties`, ...) that upstream rejects
  with HTTP 400; guard terminal model turns and unresponded function calls in
  `normalizeGeminiContents`.
- **DeepSeek**: dedupe same-name tools for DeepSeek models (#3333).
- **Thinking**: `xhigh` added to claude-adaptive thinking levels; Kiro effort
  tiers clamp xhigh to high on 4.6 models (which reject it) while accepting max;
  opencode-go clamps deepseek `reasoning_effort: "max"` to `"high"` for mimo
  backends.
- **Capabilities**: stop caching the catalog source per module copy (#4351);
  dedupe duplicated registry imports and array entries and refresh the catalog
  invariant.
- **grok-cli**: pinned client version moved to 1.0.44 so the proxy stops
  returning HTTP 426, overridable with `GROK_CLI_VERSION` (#153).
- **Proxy**: auto-fallback to insecure TLS on self-signed certificate errors;
  hold strictProxy when no proxy resolves.
- **CodeBuddy**: parse the 6004 rate-limit error and extract `resetsAtMs`;
  forward `recurring` for codebuddy-intl quota packs (#4422).
- **Usage**: key live byApiKey stats by the full API key to prevent team-key
  collision, preserving API-key attribution on both the live path and the
  overlay.
- **Dashboard**: exclude hidden providers from the usage-stats provider list;
  `ModelSelectModal` satisfies react-hooks/set-state-in-effect; the request-details
  drawer shows an explicit "Payload truncated" notice (with original size) instead
  of rendering the truncation marker as if it were the payload.
- **commandcode**: replay raw byte chunks so no NDJSON line is split.
- **Providers**: `POST /api/providers` is O(1) in pool size for the
  MAX(priority)+1 path while explicit-priority callers still reindex the pool
  (#4311); deepseek-v4-1-flash vision alias; zed added to live-catalog
  providers; the CLI model selector takes aliases from `/api/providers` and
  filters by active connections.
- **Tailscale**: cap enable-flow health wait at 20s.
- **Antigravity**: rewrite all Hermes identity variants, not just the legacy
  sentence; stop emitting empty `<think>` markers into OpenAI content; decloak
  tool names when toolNameMap misses, with a suffix-stripping fallback (#4342).

## Reliability & Compatibility

- **Grok CLI upstream merge (#153)**: merged upstream's
  `fix(grok-cli): bump advertised client version past the 426 upgrade gate`.
  Our implementation already pins `1.0.44` (superseding the upstream `1.0.13`
  default) and keeps the `GROK_CLI_VERSION` env override, so every conflict
  resolved in our favour; no stale `0.2.93`/`0.2.99` fingerprint survives.
  Adopted upstream's documented `GROK_CLI_VERSION` row in `README.md`.
- **Cherry-pick repair pass**: the v0.5.95 conflict resolutions re-introduced a
  duplicate `buildModelsList`/`capabilitiesFromServiceKind` in
  `src/app/api/v1/models/route.js` that broke the build; restored the 97-line
  route and ported upstream's combo-limit publishing (UI-alias → provider-id
  seat resolution, nested-combo window expansion) into
  `src/sse/services/allowedModels.js`, leaving exactly one
  `aggregateComboCapabilities` in `open-sse/services/combo.js`.
- **Executor header contract**: the `buildHeaders(credentials, stream, url,
  model, body)` slot contract was completed across executors — default,
  opencode, and opencode-go now read the model from slot 4 and the body from
  slot 5, matching `codex.js` and `base.execute()`.
- **Codex responses-lite**: ported the missing half of the transport
  (`stripStoredItemReferences` with lite-prefix preservation, the low-effort
  clamp, the `additional_tools` input prefix, `reasoning.context: "all_turns"`);
  `thinkingLevels` honours a codex registry override before the glob so Sol/Luna
  keep low..max while gpt-6-astra keeps the full ladder.
- **Conflict-marker cleanup**: three follow-up rounds removed markers left in
  `claude.js`, capabilities, v1/models, the cli connect pick, and cli-tools
  files; `claude.js` regained upstream's assistant-anchor loop for
  `anchorClaudeCache`.
- **Tests**: 13 tests broken by the resolutions repaired; golden url/header
  snapshots regenerated and the app's own version masked
  (`VansRouter/<version>` → `VansRouter/<VER>`) so release bumps no longer churn
  them, while pinned upstream CLI versions stay guarded.
- **Frontend**: usage charts and `marked` lazy-loaded, keeping recharts out of
  dashboard initial bundles; the Hermes card uses the official Nous Research
  logo.

## Verification

- `pnpm run build` → exit 0 ("build complete"; 0 "Attempted import error")
- `npx eslint . --quiet --no-warn-ignored` → exit 0
- `node scripts/lint-undef.cjs` → exit 0 ("no-undef lint: clean")
- `pnpm test` → exit 0: 4148 passed | 121 skipped | 1 todo (4270), zero
  failures, across 408 test files (390 passed / 18 skipped)

## Known gaps (not claimed as verified)

- `hive/zai-org/glm-5.3-flash` streams tool calls **without** `arguments`
  (`function.name` only, then `finish_reason: "tool_calls"`, `completion_tokens: 1`).
  Reproduced live through the proxy; the same route keeps arguments for
  `deepseek-ai/deepseek-v4.1-flash` and GLM works non-streamed, so this is upstream.
  The model is therefore marked `tools: false` and should be used for
  vision/analysis, not tool work, until Hive fixes it.
- The grok-cli version gate was not live-verified against
  `cli-chat-proxy.grok.com` from this checkout (needs a connected account); the
  bump follows the upstream error message in issue #153 and the default is env
  overridable.
- The Gemini Live STT WebSocket path was exercised only by its unit suite; no real
  Google Live session was run.

# v0.91.51 (2026-09-28)

## Fixed

- **Universal tool name length fitting across all provider formats (issue #148)** — Upstream OpenAI-compatible gateways (such as kiosapi.com, OneAPI, OpenAI RFC) and OpenCode Responses API (`muse-spark-1.3-contributor`) reject requests with HTTP 400 when a function tool name exceeds 64 characters (`name must be at most 64 characters, got 68`). Added `ensureFittedToolNames` centrally in `open-sse/translator/index.js` (`translateRequest`), fitting over-long names to <= 64 characters across all formats (`openai`, `openai-responses`, `claude`, `gemini`) using a deterministic numeric suffix scheme (`_1`, `_2`) that avoids collisions while preserving prompt caching. Rewrites `tool_choice`, `messages` history tool calls, and Responses `input` function calls. Reverse mapping is stored in `_toolNameMap` so response translators transparently restore original tool names to clients. Reconciled Gemini and Antigravity function name sanitizers to use `fitToolName`.
- **Tencent CodeBuddy WAF 11128 error neutralization (issue #150)** — Tencent CodeBuddy (`copilot.tencent.com` and `codebuddy.ai`) WAF screens request bodies for rival CLI identity markers (such as Claude Code system prompt `You are Claude Code, Anthropic's official CLI for Claude...`) and blocks requests with HTTP 400 code 11128 `Illegal API invocation from an unapproved channel`. Added `open-sse/executors/codebuddyShared.js` shared by `codebuddy-intl` and `codebuddy-cn` to rewrite competitor identity markers into neutral assistant prompts in `system` and `assistant` messages before dispatch, while preserving user and tool messages byte-for-byte. Also compacts oversized tool schemas (>64KB), harvests rotated Bearer tokens from response authorization headers, and maps code 11128 as `isContentFilter: true` in `open-sse/config/errorConfig.js` to avoid cascading account cooldown burns.

## Features

- **OpenCode Free Space Bunny Free model** — Added `space-bunny-free` to the built-in models list in `open-sse/providers/registry/opencode.js`.

## Tests

- Added `tests/unit/issue-148-long-tool-name-all-providers.test.js` verifying tool name fitting and transparent response restoration across OpenAI and Responses API formats.
- Added `tests/unit/issue-150-codebuddy-unapproved-channel.test.js` validating Claude Code identity neutralization, ZCode marker sanitization, oversized tool compaction, token rotation, and 11128 content-filter error mapping.
- Verified test suite: 338 test files / 3,735 tests passing (0 failures).

# v0.91.50 (2026-09-26)

## Release Infrastructure

- **The workflow linter now passes** — the `publish-npm` step polled the npm registry in a `for attempt in …` loop that never read `attempt`, which shellcheck reports as SC2034 and actionlint surfaces as a hard failure. The final error now names how many attempts were made, which is the information the loop existed to produce. Pre-existing rather than new: the loop arrived in `dd9a1f3d`, and the lint step sits after the two validation steps that had been failing, so it had never run. Reproduced locally by extracting every `run:` block and running the real shellcheck over it — SC2034 reported before the change, zero after.
- **Compose validation no longer requires a file CI cannot have** — `docker compose config -q` failed on the runner with `env file …/.env not found`, because `docker-compose.yml` declares `env_file: .env` and only `.env.example` is committed. The obvious fix — marking the file `required: false`, available since Compose v2.24.0 — was rejected after checking what that file carries: `environment:` sets only 5 of the 22 variables the container receives, so making it optional would drop `INITIAL_PASSWORD` (falling back to the `123456` default), `JWT_SECRET`, `API_KEY_SECRET` and `REQUIRE_API_KEY`, and would remove the very `env_file` path the step exists to validate. `.env` is mandatory by design, documented in four places. The step now creates the documented starting point instead. Reproduced locally first: without a `.env` the command exits 14 with the runner's exact message, and `cp .env.example .env` makes it exit 0.
- **A failed release smoke now says why** — `smokeRelease` spawned the release with `stdio: "ignore"`, so a server that died on startup reported only `Smoke server exited with 1` and its output was gone. Reproducing that by hand is the expensive part of a release failure, so the tail of what the release printed is now appended to the error. The pipes are drained as they fill, since a full pipe would stall the server.

- **Container smoke no longer needs to delete a host directory it cannot delete** — `scripts/smoke-container.cjs` bind-mounted a host temp directory at `/app/data`. The image sets no `USER`, so the container writes as root and every file it leaves behind is root-owned, which made cleanup fail on hosted runners with `EACCES: permission denied, rmdir '…/data/auth'`. An earlier attempt here made the tree `chmod 0777` before deleting it, which cannot work: POSIX refuses `chmod` on a file you do not own, the `EPERM` was swallowed by a `catch {}`, and the delete then failed exactly as before. The fix removes the problem rather than the symptom — the container gets a named volume, so there is no host directory and no host-side permission to lose. `docker run -v name:/path` creates the volume on first use, so no explicit create step is needed, and the volume is removed alongside the container. `removeTree` and the `mkdtemp` are gone, along with the `os` import they were the only users of. This step had never run green in CI: the file arrived in `dd9a1f3d`, after the last passing Core CI run, so this is the first execution of it.

## Fixed

- **CLI smoke test tar extraction on Windows** — `smoke-package.cjs` ran `tar -xzf <tarball> -C <tmpdir>`. On Windows (bsdtar), `-C` changes the working directory before opening the archive; with a relative tarball path, bsdtar could not find the file inside the temp directory (`Cannot open: No such file`). Resolving to an absolute path hit a second Windows trap in Git's GNU tar: drive letters (`D:\...`) are parsed as remote tape hosts (`Cannot connect to D:`), and Windows path delimiters can fail inside `-C`. `smoke-package.cjs` and `validate-package.cjs` now feed the archive bytes through stdin using explicit standard input flags (`tar -xzf -` with `cwd: <tmpdir>`, `tar -tzf -`, `tar -xzOf -`), eliminating remote-host parsing, path escaping, and relative-path lookup across all platforms.
- **Windows standalone release missing Next.js runtime packages (`@swc/helpers`)** — Next.js standalone file tracing emits internal dependencies (`@swc/helpers`, `@next/env`) only into the `.pnpm` virtual store. On Windows, `fixStandaloneSymlinks` converts directory symlinks to junctions, which `fs.cpSync` copies as plain directories. When `node_modules/next` became a disconnected directory without symlink resolution to `.pnpm`, `server.js` startup failed with `Cannot find module '@swc/helpers/_/_interop_require_default'`. `scripts/build.js` now bundles `@swc/helpers`, `@next/env`, `react`, and `react-dom` directly into standalone `node_modules` via `copyPackageClosure`, ensuring full self-containment on Windows.
- **An explicit `DATA_DIR` is no longer silently discarded on macOS (issue found by CI)** — the temp-path guard added in v0.8.9 treats any `DATA_DIR` under `/var/folders/` as a smoke directory, and macOS reports its per-user temp root there. A production run — which the guard keys on via `NODE_ENV=production` — therefore redirected to `~/.9router` and wrote the database somewhere the operator never configured, with only a warning to explain the empty DB that followed. The release artifact check hit this on `macos-latest`: it runs the release as production in a `os.tmpdir()` sandbox, and the sandbox DB never appeared, so the artifact looked as if it ignored `DATA_DIR`. The guard is kept — it prevents a genuinely disposable path from silently becoming the store — and a `DATA_DIR_ALLOW_TEMP=1` opt-out declares a sandbox disposable, which the two smoke harnesses that build one now set. Only the exact string `1` enables it, like every other boolean flag here, so `DATA_DIR_ALLOW_TEMP=false` cannot quietly disable the guard. Documented in `.env.example`. Four behavioural tests, the first of any kind for this function: the guard previously had none, so the redirect was invisible to the suite.
- **Release activation now works on Windows** — `activate()` wrote a temporary junction and renamed it over the live `current` link, and Windows refuses to rename over an existing junction (`EPERM`), so every deployment on Windows threw before the link was swapped. Pre-existing rather than new: before `dd9a1f3d` the junction creation itself failed there, so the function was already broken on Windows and that commit only moved the failure. POSIX keeps the atomic replace; Windows removes the link first, which leaves a brief window where it does not exist — unavoidable, since Windows has no `RENAME_EXCHANGE` and a text-file indirection hits the same limit. The removal goes through one shared helper that picks `rmdir` or `unlink` from the node's real type rather than from a platform flag, which is what keeps a simulated-Windows run honest: it links a POSIX symlink on Linux, and that has to unlink.
- **`fs.cpSync` silently does nothing for Windows junctions in the release copy** — `deploy-atomic` stages a release with `fs.cpSync(builtStandalone, stagedRelease, { recursive: true, verbatimSymlinks: true })`, and `cpSync` dispatches on `lstat`. A junction lstats as a directory, so it takes the `onDir` branch and materialises the link as a real directory copy; `verbatimSymlinks` is read only by `onLink`, which a junction never reaches. Two consequences, both now stated rather than assumed. Nothing is left pointing into the build tree, so the release is self-contained on Windows by construction and `makeReleaseSelfContained` correctly finds nothing to rewrite. But the Windows artifact carries a full copy of every pnpm package where POSIX carries a link, so it is materially larger — the divergence Node's own output tracing avoids by creating junctions at all. Not changed here: preserving them needs a copy routine that recognises reparse points, which cannot be exercised without a Windows runner. An earlier draft of this entry claimed the opposite failure — that `collectSymlinks` missed links which then pointed back into a build tree deploy-atomic deletes — and added junction detection to fix it. That was wrong, and the Windows runner is what disproved it: the detection was never reached, because the copy had already dissolved the junctions. It has been reverted, and the test now pins the real per-platform shape so a future Node upgrade that changes `cpSync` dispatch fails loudly instead of quietly.
- **OpenCode Zen is present in the provider list (issue #121) — no change was needed** — `AI_PROVIDERS` is derived from the registry through `byCategory()`, and `opencode-zen` declares `category: "apikey"` with no `hidden` flag, so it is listed. The original report came from grepping the literal string in `providers.js`, which is built at runtime and therefore contains no provider names. A regression test now pins the actual contract (listed, not hidden, `ocz` alias intact) so the next check does not repeat the false negative.
- **Removed a dead duplicate provider logo** — `public/providers/muse.webp` was byte-identical to `muse-spark-web.webp` (same md5) and no provider has id `muse`, so the `/providers/{id}.webp` convention never loaded it. The Meta logo that the API-key provider actually uses, `meta.webp`, is unaffected.
- **Antigravity 403 `VALIDATION_REQUIRED` cooldown** — Google answers `403 PERMISSION_DENIED` with `reason: VALIDATION_REQUIRED` and a `validation_url` when it wants the account owner to verify in a browser. The account's quota still reads healthy, so the error body is the only signal, and nothing recognised the reason — it fell through to the generic 403 rule and re-entered rotation after two minutes, burning a fallback slot each time. Measured live across 21 accounts: 429 and 403 alternating until `fallback attempt limit reached (6)`, with healthy accounts never reached. Now held out for an hour. The account itself still needs a human to visit its `validation_url`.
- **Antigravity quota probe no longer reports an ineligible account as healthy** — A 403 from the quota endpoint produced the same "Chat may still work" message as a closed-off quota API, and `refreshAntigravityQuota` collapsed that and any other failure into a bare `null`, indistinguishable from "no data yet". An account Google had marked `VALIDATION_REQUIRED` therefore looked healthy on the dashboard and only revealed itself when a real request 403'd. A 403 is now inspected: `VALIDATION_REQUIRED` is reported as ineligible, and the reason is logged rather than discarded. Behaviour is otherwise unchanged — still `null`, still preserves the known cache.
- **NVIDIA NIM combo 404 (issue #146, PR #145)** — A combo member built from a registry id that already carries its org prefix (`nvidia/nvidia/nemotron-…`) was rejected. Two independent sites assumed one canonical string: the allowlist from `buildConnectedProviderIds` strips one prefix while the registry stores it prefixed, so neither form resolved. `chat.js` now probes both forms, as `embeddings.js` already did, and `findModel` retries as `<alias>/<id>`. No registry carries a bare id colliding with another entry's prefixed tail, so the retry is unambiguous. Verified against NVIDIA NIM live: both forms now emit the same org-prefixed upstream model and answer `200`.
- **Antigravity 400 on nested array tool schemas (issue #144)** — `cleanJSONSchemaForAntigravity` inferred a missing `type=object` but had no equivalent for arrays, so a nested array reached Google without `items` and was rejected with `items.items: missing field`. Added `ensureArrayItems`, filling the innermost gap with `{type: "string"}`. Verified against `ag/gemini-3.8-flash-high` live: the schema from the issue now returns `200` where it previously returned `400`.

## Corrected

- **Duplicated version literals collapsed into existing constants** — `anthropic-version: "2023-06-01"` appeared 19 times across 9 files while `ANTHROPIC_API_VERSION` already sat in `providers/shared.js` described as the "single source". All nineteen now reference it; the value is identical at every site, so behaviour cannot change. A production build caught the last five: an earlier sweep filtered with `grep -v "/test"`, which matched the path `src/app/api/providers/[id]/test/testUtils.js` and hid a live API route from the results — the real test directory is `tests/`. Cursor's client version was a genuine latent bug rather than plain duplication: `cursorChecksum.js` hardcoded `3.13.25` while `registry/cursor.js` carried a separate `clientVersion` that *is* read by `src/lib/oauth/services/cursor.js`, so bumping the registry left the checksum path sending the old version. The commit hash existed only in that hardcoded copy. Both are now `CURSOR_IDE_VERSION` / `CURSOR_IDE_COMMIT`.
- **Dead-model list removed** — `DEAD_FREE_OPENCODE_MODELS` was a source-level snapshot of which free-tier ids upstream rejects, with no way to expire. It protected nothing: `/v1/models` never consulted it and routing ignored it, so a dead id was still advertised and still served before failing. It was also wrong twice — it hid two models that answer `200`, and one of its four entries could never be reached behind the `-free` suffix rule. A wrong id now fails on use, and that error names the id.

## Reliability & Upstream Parity

- **Env prefix standardization** — Standardized runtime env vars on `VANSROUTER_*` with legacy `NINEROUTER_*` / `VANROUTER_*` aliases kept for compatibility: peer token (`custom-server.js`, `src/lib/auth/trustedPeer.js`), max body bytes (`src/sse/utils/boundedBody.js`), and skip-update-check (`src/app/api/version/route.js`, smoke scripts). Documented in `.env.example`.
- **Migration lock liveness hardening** — `docker/migrate-legacy-volume.cjs` reclaims locks whose owner PID is dead instead of crash-looping for the 6-hour stale window.

## Reliability & Deployment Hardening

- **Atomic deployment standalone symlink isolation** — In `scripts/deploy-atomic.cjs`, rewritten Next.js standalone pnpm symlinks whose targets resolve into the temporary build tree (`NEXT_DIST_DIR`) to relative intra-release links (`makeReleaseSelfContained`). Temporary build paths are cleaned *before* running production smoke checks, preventing `Cannot find module 'next'` runtime crashes when deploying via PM2.
- **CLI package dependency closure** — Bundled Next.js server runtime and complete `open` package dependency closure into the published CLI package (`cli/scripts/build-cli.js`). Moved `better-sqlite3` native installation out of npm postinstall to lazy first-launch initialization (`cli.js`) with automatic fallback to Node's built-in `node:sqlite`, eliminating native C++ ABI compilation failures across Node 20/22/musl environments.
- **Docker legacy volume migration deadlock fix** — Added process PID liveness detection (`isLockOwnerAlive`) in `docker/migrate-legacy-volume.cjs`. If a container terminates abruptly (OOMKilled, host restart) during migration, stale locks from dead processes are automatically reclaimed on subsequent boot instead of triggering a 6-hour entrypoint crash-loop under `set -eu`.
- **Docker multi-arch native binary pinning** — Pinned `better-sqlite3` musl prebuilt binaries with sha256 checksums in `Dockerfile` and `docker/native-deps/package-lock.json`, eliminating fragile source compilation in emulated ARM64 QEMU builds.
- **CI/CD promotion shell syntax fix** — Fixed bash regex condition syntax `[[ "$STAGING_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]` in `.github/workflows/release.yml` under GitHub Actions runner environment.

## Provider & Model Enhancements

- **Free-tier model zero-pricing** — Registered wildcard patterns `*:free` and `*-free` in `open-sse/providers/pricing.js` to assign zero-rate cost ($0.00) across all input, output, cached, and reasoning tokens, preventing false quota deductions for free community models.
- **DeepSeek V4.1 Flash Free multimodal vision** — Added explicit multimodal capability entry (`vision: true`, 1M contextWindow) for `tokenharbor/deepseek-v4.1-flash:free` in `open-sse/providers/capabilities.js`.
- **OpenCode Free error translation** — In `open-sse/executors/opencode.js`, mapped upstream OpenCode `ModelError` (401) to HTTP 404 `model_not_found` and `Model is unavailable` (400) to HTTP 503 `service_unavailable`, preventing confusing `invalid_api_key` errors on public no-auth endpoints.
- **OpenCode zen-lane auth fallback** — A keyed `opencode-zen` connection that lost its key could send `Authorization: Bearer undefined`, which the upstream reads as no credential at all. The `public` fallback now applies to every lane this executor serves; a real key still takes precedence.
- **OpenCode dead-model list widened** — `suggested-models/filters.js` now excludes four ids measured as rejected through our own `/v1/chat/completions` on 2026-09-26 (`deepseek-v4-flash-free`, `hy3-free`, `jev-1.13-free`, `deepseek-v4.1-flash:free`), with the observed status of each recorded next to it. `space-bunny-free` and both `muse-spark-*-contributor-free` models answer, and stay offered.
- **Build-time OOM misreporting** — The no-undef pre-step inside `scripts/build.js` peaks around 1.2 GB and took 91 s; when the kernel OOM-killed it the build reported `Next.js build failed` even though Next never started. The pre-step is now skippable with `SKIP_PREBUILD_LINT=1` (CI already runs it as its own step), and static-generation worker count can be capped with `NEXT_BUILD_CPUS`. Both default to the previous behaviour, so release and CI builds are unchanged.

## Tests

- Added `tests/unit/legacy-volume-migration.test.js` covering lock recovery on dead PID owners, canonical DB preservation, and sidecar quarantine.
- Added `tests/unit/release-hardening.test.js` validating package closure, tarball integrity, and standalone symlink containment.
- Added `tests/unit/remote-password-bootstrap.test.js` covering the remote default-password contract against the route itself; the previous post-merge guard asserted the same rule by grepping the source for a `status: 403` string, which only proved the text existed and broke on every refactor.
- Extended `tests/unit/tokenharbor-provider.test.js` asserting multimodal vision and zero-rate pricing for `deepseek-v4.1-flash:free`.
- Verified test suite: 326 test files / 3,664 tests passing.

# v0.91.33 (2026-09-25)

## Features

- **TokenHarbor provider integration** — Added `tokenharbor` provider (`open-sse/providers/registry/tokenharbor.js`, priority `118`, alias `th`/`tokenharbor`), connecting to `https://tokenharbor.ai/v1`. Supports multi-transport routing across standard OpenAI `/v1/chat/completions`, native Claude `/v1/messages` (with `x-api-key` and `anthropic-version`), OpenAI Responses `/v1/responses`, and image generations `/v1/images/generations`. Includes native model catalog (`th-orchestra`, `claude-opus-5`, `claude-sonnet-5`, `deepseek-v4-flash`, etc.) with passthrough model support and dynamic catalog fetch from `https://tokenharbor.ai/v1/models`.

## Reliability & Compatibility

- **Cursor ConnectRPC trailer error handling (Issue #131)** — Fixed silent 0-token empty turn responses (`OUT 0`, `content: null`) in `open-sse/executors/cursor.js`. Previously, `decodeAgentFrames` dropped ConnectRPC trailer frames (`flags & 0x02`), silently discarding upstream error responses (e.g., quota exhaustion, rate limits, or free tier restrictions) as empty success. ConnectRPC trailer error frames are now parsed and surfaced properly as HTTP 429/400 errors.
- **Cursor model resolution in executeAgent** — Resolved upstream model targeting in `executeAgent` via `resolveCursorUpstreamModel(model)` so `"default"` and `"cu/default"` map to `claude-4.5-sonnet` instead of forwarding an unmapped placeholder to the backend.
- **Cursor client fingerprint update** — Bumped `x-cursor-client-version` to `3.13.25` and `x-cursor-client-commit` to `d5c0e77a0214208f36b56d42e8e787de88d02ea4` in `open-sse/utils/cursorChecksum.js` and `open-sse/providers/registry/cursor.js` to match current Cursor IDE releases.
- **Cursor direct HTTP/2 catalog fetch** — Eliminated doomed HTTP/1 `fetch()` attempt against HTTP/2-only `agent.api5.cursor.sh` in `open-sse/services/cursorModels.js`, connecting directly via HTTP/2 multiplexing.
- **Cursor token expiration check** — `testOAuthConnection` in `src/app/api/providers/[id]/test/testUtils.js` now validates the JWT `exp` claim for Cursor credentials, rejecting expired tokens immediately instead of false-positive passes.
- **Cursor Agent Protobuf defensive decoding** — Guarded map pair decoding in `open-sse/utils/cursorAgentProtobuf.js` to handle malformed protobuf frames safely.

## Tests

- Added `tests/unit/tokenharbor-provider.test.js` verifying provider transport registration, authentication headers, and aliases.
- Added `tests/unit/cursor-test-connection.test.js` validating JWT expiration checking for Cursor auth.
- Extended `tests/unit/cursor-agent-proto.test.js` with ConnectRPC trailer error parsing and model resolution test cases.
- Updated `tests/unit/cursor-models.test.js` with direct HTTP/2 mock verification and refreshed golden header snapshots for v0.91.33.

# v0.91.32 (2026-09-24)

## Reliability & Performance

- **LoopGuard event loop freeze fix (Issue #132)** — Resolved an $O(N^4)$ polynomial search trap in `open-sse/utils/loopGuard.js` where `detectSequenceRepeat` previously performed unconstrained combinatorial window slicing across all historical messages in long agent sessions (>600 messages / >700KB bodies), freezing Node.js's main event loop for >160 seconds and causing container termination (exitCode=137 by Docker watchdog). Bounded sequence detection to `RECENT_TOOL_WINDOW = 40` and `MAX_SEQUENCE_LENGTH = 6`. Execution time on 1,200 messages dropped from 165,557ms to 25ms.
- **LoopGuard deep-key argument normalization** — `normalizeArgs` now uses recursive object key sorting instead of `JSON.stringify(obj, keys)` array replacers (which stripped nested properties by ECMAScript spec), preventing distinct tool calls with nested arguments from falsely colliding and triggering loop aborts.
- **LoopGuard per-message sentence deduplication** — `detectTextRepeat` wraps sentence counts per message in a unique `Set`, preventing intra-turn markdown tables, repeated list bullets, or separator rows within a single assistant message from falsely triggering loop detection. Messages larger than 4KB (code/diff dumps) skip sentence-level splitting to prevent main-thread regex spikes.
- **Provider format detection optimization** — In `open-sse/services/provider.js`, replaced synchronous `body.messages.flatMap()` and triple `.some()` scans on multimodal payloads with a short-circuiting `for..of` loop with early exit on first image or tool match, eliminating massive heap allocations and CPU latency on large histories.
- **Linux runtime detection fix (Issue #141)** — Removed the `/run/systemd/system` filesystem check in `src/shared/utils/runtime.js` that previously caused ordinary interactive terminal sessions on Linux to be falsely detected as systemd services. Runtime detection now checks `INVOCATION_ID` or `JOURNAL_STREAM`, returning `"direct"` for terminal executions and preventing unintended `sudo systemctl restart` commands.

## Tests

- Extended `tests/unit/loop-guard.test.js` with 1,200-message / 600-tool-call performance benchmarks (<50ms limit), nested argument preservation assertions, and intra-message table repeat tolerance tests.
- Updated `tests/unit/runtime-detect.test.js` to assert `"direct"` runtime for interactive Linux shells.
- Refreshed version-bearing golden headers for 0.91.32. Full suite passes: 304 files passed / 13 skipped, 3524 tests passed, 0 failures.

# v0.91.31 (2026-09-24)

## Features

- **OpenCode Zen keyed lane** — `OpenCodeExecutor` now serves both OpenCode providers: the keyless free lane (`opencode`) and the keyed Zen lane (`opencode-zen`, aliases `ocz`). The executor carries the official-client fingerprint (pinned `opencode/1.18.31` User-Agent, canonical `ses_`/`msg_` ids, cloaked bash/glob/grep/read tool quartet) while sending the user's own API key instead of `Bearer public`, so paid Zen models work without the free tier's client-identity 403. Lane routing picks `/zen/v1/chat/completions`, `/zen/v1/messages` or `/zen/v1/responses` from the source-format transport chatCore selected, falling back to the model's declared registry format; responses-only models never downgrade, and the Claude transport applies its own `x-api-key` + `anthropic-version` contract.

## Reliability & Compatibility

- **Forced upstream streaming** — `opencode-zen` declares `forceStream: true`, mirroring the free lane: Zen's free tier rejects non-streaming bodies, so chatCore forces SSE upstream and aggregates it back to JSON for non-stream clients. `transformRequest` also pins `body.stream` from the transport's stream flag because the identity openai-to-openai translator never writes it.
- **Free-tier limit messages** — the IP-limit 429/403 rewrite is now scoped to the keyless free lane (`provider === "opencode"`); keyed-lane errors keep the upstream text.

## Release Infrastructure

- **Dockerfile ownership scope** — the runtime stage now chowns only the writable paths (`/app/data`, `/app/data-home`, `/app/.next`) instead of all of `/app`, keeping the same write access for the `node` process while avoiding a recursive chown over `node_modules`.

## Code Quality

- **Shared auth application** — `applyAuth`/`setAuth` moved from `open-sse/executors/default.js` into `open-sse/providers/shared.js` and reused by `default.js`, `opencode.js` and `opencode-go.js`, deleting three copies of the scheme/`anthropicVersion` branch. Registry `transport.auth` descriptors remain the single source of truth.
- **Registry-driven lane URLs** — `OpenCodeExecutor.buildUrl` resolves the keyed lane's endpoint through `resolveTransport(provider, format)` instead of re-hardcoding the `/zen/v1/*` paths next to the registry.
- **Shared OpenCode helpers** — `baseModelId` and the Responses-lane reasoning normaliser moved to `open-sse/utils/opencodeIdentity.js`, removing byte-identical copies in `opencode.js` and `opencode-go.js`.
- **Dead code and dead dependency** — deleted `open-sse/executors/antigravity/sseCollect.js` (149 lines) and `open-sse/handlers/responsesHandler.js` (99 lines), neither referenced by runtime code, and dropped the unused `uuid` dependency (zero imports; `crypto.randomUUID()` is used where an id is needed).

## Tests

- Added `tests/unit/opencode-zen-executor.test.js` (executor registration under id and alias, forced streaming, `body.stream` pinning, keyed fingerprint headers, tool-quartet cloaking, lane URL routing, Claude transport auth, keyless free lane).
- Extended `tests/unit/opencode-session.test.js` with the free lane's `forceStream` registry contract and refreshed the version-bearing golden headers for 0.91.31.
- Full suite on the release commit: 304 files passed / 13 skipped, 3519 tests passed / 82 skipped, 0 failures (`npx vitest run -c tests/vitest.config.js`); `node scripts/build.js` completed with `build complete`. Provider behaviour is covered by unit-level wire assertions only — no live OpenCode Zen account was exercised for this release.

# v0.91.30 (2026-09-23)

## Features

- **Upstream sync queue** — Landed the 28-item adoption queue from the `83af3f18` → `21583c03e` (v0.5.85) triage: provider and model coverage, translator and stream fixes, capability metadata, CLI-tool cards, analytics, combo presets, and the Qoder, CommandCode, OpenCode, Antigravity, Kiro and Cursor provider fixes. Every item was classified ADOPT / SKIP / HYBRID against the fork's custom logic before landing, and the triage reports are committed under `.docs/audit/`.
- **Claude 5 generation and CLI-tool model defaults** — `open-sse/providers/registry/claude.js` now declares `claude-opus-5`, `claude-sonnet-5`, `claude-fable-5` and `claude-fable-5-1` alongside the existing 4.x rows (appended, so the provider default model is unchanged). The Claude Code CLI defaults already wrote `cc/claude-fable-5` and `cc/claude-sonnet-5` while the registry declared neither, so those ids never appeared in the model list. A new catalog invariant fails whenever a provider-qualified CLI-tool default names a model the catalog does not declare; it immediately caught the inherited dead default `gemini/gemini-3.1-pro` (upstream has the same bug), now pointed at the declared `gemini-3.1-pro-preview`.
- **Provider registry parity** — Added the verified-missing upstream rows: Baidu +7, TokenRouter +22, API Airforce +3, Xiaomi MiMo +2, CommandCode +11 and Qoder +5 (whose `qmodel_38max` and `qfmodel` were already referenced by the context-tier helper and its tests while the registry lagged), plus a new `qoder-cn` provider copied byte-identical from upstream and registered as `p148`.
- **Deliberately not adopted, and why** — OpenCode Zen keyed-lane `-free` ids stay out of the catalog until the fingerprint executor lands (`tests/unit/opencode-zen-models.test.js:116`), CodeBuddy CN stays in exact parity with CodeBuddy International (`tests/unit/codebuddy-intl-capabilities.test.js:13`) while upstream's two lists differ, and `devin-cli` keeps its intentionally empty model list (model validity belongs to the installed Devin CLI/ACP).
- **CLI tools** — Added `pi`, `omp`, `crush`, `forge`, `smelt` and `codewhale` settings routes with a generic card, then collapsed the repeated plumbing: 19 copies of the `where`/`which` install probe and 11 copies of the JSONC reader now share two primitives in `src/app/api/cli-tools/_shared/cliConfig.js` (35 lines), taking the rewritten routes from 3008 to 2460 lines. Shared primitives were chosen over a callback-style route factory because the routes differ materially (JSON vs TOML vs YAML, different paths and defaults).
- **Combos** — Cursor and Claude presets with bulk edit actions, combo capability aggregation into `/v1/models`, and the vision capability surfaced in the combo editor. The dashboard carried a drifted 222-line copy of `ComboFormModal` (the vision work landed only there); the canonical `src/shared/components/ComboFormModal.js` now owns that behaviour and the page dropped from 975 to 647 lines.
- **Usage and analytics** — Requests mode with provider and model breakdowns and an all-time period, a real Ollama quota tracker with the free-plan monthly window, DeepSeek credit balance shown as currency, and a bounded `lastUsed` scan.
- **Models and providers** — `deepseek-v4.1-flash` with effort levels and vision, per-gateway catalog scoping, the Claude Code `[1m]` marker with the auto-compact window, the OpenCode Zen API-key provider, the HuggingFace Inference Providers router with `sttConfig`, self-hosted embedding/STT/TTS registry entries, Qoder context-tier escalation, the Antigravity weekly quota window, CommandCode capability declarations, and OpenCode decoy-tool cloaking with Muse tool-choice normalisation.
- **Localisation** — The Persian locale is registered (`LOCALES`, the switcher map and a collapsed `normalizeLocale`), so `public/i18n/literals/fa.json` is reachable instead of being coerced to English.

## Reliability & Compatibility

- **Content-filter refusals are policy errors, not provider failures** — The moderation wordings a relay can return (`Content Exists Risk`, `sensitive words detected`, `sensitive content`, `content-blocked`) now classify as a non-fallback policy refusal. Because text rules are matched before status rules, a refusal arriving on a 5xx or 429 no longer cools the account down, and `checkFallbackError` reports `isContentFilter` so callers can tell a refusal from a transport failure. The result field is named `isPolicyError`, which is what `classifyError()` reads — it previously emitted `policyError`, so the flag had no reader. Refusals are also kept out of provider-failure accounting: five of them on a failure-eligible status could open the circuit breaker and block every account on that provider. The gateway error log (`open-sse/utils/errorLog.js`) is now wired into the provider-error branch, so a refusal is recorded as `POLICY` and a transport failure as `PROVIDER`.
- **Request body ceilings on every entry point** — A shared bounded reader rejects an oversized body with 413 before parsing, reads the stream rather than buffering `request.text()`, counts bytes accurately rather than UTF-16 length, and is used by the chat, responses, embeddings, TTS, search, fetch and image handlers. RTK sizes a request without serialising it.
- **Account and auth hygiene** — A request-scoped 4xx no longer cools down a healthy account (a single-connection pool used to answer every later request with a copy of the first error), and re-validation clears stale connection health state.
- **Streaming and translation** — Aborts are reported in-band after a 200 response instead of as a transport error, usage is reported on `response.completed`, a Claude refusal maps to `content_filter`, replayed reasoning fields are dropped for Groq, Mistral and Cerebras, and the duplicated Kiro tool-name restore logic now has one helper in `translator/concerns/`.
- **Provider paths** — Cursor no longer produces AgentService empty turns or silent tool hangs, and its dated model ids resolve through one lookup; Antigravity stops sending `requestType: agent` (which made Google return a detail-free 429) and keeps its weekly quota window; the MITM passthrough strips Gemini schema keywords the upstream rejects; OpenCode keeps free-tier session and request ids stable and resolves its lane from the registry instead of a hardcoded model set.
- **Fork invariants preserved** — ACL per API key (`allowedProviders` / `allowedCombos` / `allowedKinds`), ZCode, VansAI branding, the SearXNG fallback, the persistent `9router-data` volume and `src/mitm/` are untouched across the range. Evidence: the ACL regression lock (7 files, 134 tests) is green.
- **Maintainability** — The Antigravity thought-signature store lost its write-only half (the KV mirror and the async reader with zero call sites: 199 → 88 lines), the usage charts share one `fmtTokens`, and dead weight went: three `propTypes` blocks React 19 ignores, an ignored `responseModel` parameter, `chalk`/`commander`/`ws` (zero imports under `cli/`) and `uuid` (replaced by six lines of `node:crypto` producing byte-identical UUIDv5 output).

## Repository hygiene

- One-time CRLF → LF blob normalisation for files the range touched, so a review diff should be read with `--ignore-cr-at-eol`; `git diff --check origin/main..HEAD` is clean.
- `cli/hooks/trayRuntime.js` no longer reports dirty: the worktree file was byte-identical to its blob while `.gitattributes` declares `*.js eol=crlf`, so every checkout looked modified until the blob was normalised.
- Audit material consolidated: the stale June RCA series and raw smoke dumps are gone (three files cited by code or tests were kept), and the upstream triage plus the local-change audits are committed under `.docs/audit/`.

## Tests & Verification

- Full Vitest suite at the release SHA: **303 files passed, 0 failed, 13 skipped; 3510+ tests passed, 82 skipped** (deploy-atomic fixed, golden headers refreshed).
- Lint gates: `node scripts/lint-undef.cjs` and `node scripts/lint-reacthooks.cjs` both clean.
- ACL regression lock: **7 files, 134 tests passed**.

# v0.91.22 (2026-09-14)

## Features

- **Video generation providers** — Added OpenRouter and Vertex AI (Veo) generation adapters, asynchronous polling, image-to-video inputs, Vertex service-account authentication, and model/job path validation.
- **Codex image models** — Added GPT Image 2.5, Flare, and Sunburst model coverage with the corresponding routing and capability metadata.
- **OpenCode Go model and CLI coverage** — Added newly published OpenCode Go models, runtime transport support, stable relay sessions, and provider-grouped CLI model selection with search.
- **Provider catalog parity** — Added CodeBuddy International model parity, DeepSeek 4.1 Flash routing, and restored provider compatibility for media and custom-provider connections.

## Reliability & Compatibility

- **OpenCode Go transport** — Preserved upstream affinity headers, message-format authentication, Responses routing, client session continuity, and usage accounting.
- **Database initialization** — Retries failed adapter initialization safely, closes failed adapters, and preserves SQLite WAL shutdown behavior across native and fallback drivers.
- **Streaming and translation** — Hardened Antigravity/Gemini content normalization, Claude/OpenAI tool and content handling, early end-of-stream recovery, and request logging redaction.
- **Provider and API safety** — Restored media ACL enforcement, routed compatible bulk imports through provider nodes, bounded video operation identifiers, and kept custom-provider, ZCode, branding, and persistent DB-path behavior intact.
- **Authentication refresh** — Hardened Clinepass OAuth refresh and provider/account health recovery paths.
- **Upstream compatibility merge** — Integrated the latest `origin/main` fixes for custom-provider bulk hydration and Antigravity Claude image/document input while preserving VansRouter routing, persistence, and deployment behavior.
- **Bulk provider hydration** — Resolves each compatible provider node once per batch, preventing duplicate lookup logic and keeping OpenAI-compatible, Anthropic-compatible, and embedding imports consistent.

## Release Infrastructure

- **Atomic standalone deployment** — Added isolated build/staging validation, temporary health/version smoke checks, atomic release-link activation, retained releases for rollback, and recovery when PM2 switching fails. PM2 reloads the persistent `server.js` launcher with `RELEASE_SERVER` pointing at the durable current-release link; ephemeral `/tmp` release paths are rejected, and deployment no longer deletes the live PM2 process or saves a missing process list. This removes the documented live-asset copy step that caused `Loading chunk failed` during upgrades.
- **Cross-platform build output** — Standalone symlink repair now follows `NEXT_DIST_DIR`, so custom build directories are handled without hardcoded `.next` assumptions.
- **Upgrade storage contract** — Docker documentation and compose examples consistently preserve the `9router-data` volume; installs created with historical `vansrouter-data` are copied automatically into the canonical volume without overwriting existing files; npm/CLI packaging retains the existing `DATA_DIR` and legacy JSON migration path.
- **CI cost control** — Routine branch and pull-request validation runs one cached Ubuntu/Node 22 core gate; the six-job Windows/macOS/Linux × Node 22/24 matrix runs only for CLI, runtime, build, data-path, Docker, and workflow changes or manual dispatch. Release-tag validation remains full and multi-platform. The public `main` branch now requires the core check, up-to-date branches, admin enforcement, and conversation resolution while allowing the conditional matrix to skip safely.
- **Clean-checkout portability** — Preserved LF shebangs for Node entrypoints and the Devin ACP fixture so GitHub Actions and Unix users do not receive an invalid `node\\r` interpreter after checkout. CLI SQLite runtime tests now validate both a built bundled WASM asset and the clean-source fallback ordering.
- **Semaphore wake reliability** — Kept the required account-block expiry timer referenced so queued requests wake reliably under Node 22 instead of timing out when the event loop has no other referenced work.
- **Cline non-stream compatibility** — Opted Cline and ClinePass into provider-scoped `{success,data}` envelope unwrapping before usage extraction, model-test validation, translation, and client response serialization. Flat responses and other providers remain unchanged; upstream error envelopes become proper gateway errors, including surfacing errors in direct model test pings.
- **Release hygiene** — Bounded atomic deployment release directory growth with automatic pruning of older staging directories, keeping only active and rollback targets. Cleaned unused imports across base executors, auth services, and model registries.
- **Fast Docker multi-arch build** — Runs Next.js build natively on host CPU (`--platform=$BUILDPLATFORM`) and isolates native C++ compilation of `better-sqlite3` to the target platform without installing 500+ unrelated packages under QEMU, dropping multi-arch build duration from 60+ minutes (QEMU timeout) to ~4-5 minutes. Decoupled npm publishing from Docker build so npm packages publish immediately.
- **Database corruption recovery** — Pre-flight `PRAGMA quick_check;` on startup detects truncated/malformed databases (Issue #118), automatically quarantines damaged files, and restores from the newest intact backup without silent data loss. Configurable `SQLITE_SYNCHRONOUS` enables full `fsync` commits when needed.
- **Video job affinity** — Requires active `x-connection-id` binding for video polling, preventing completed jobs from being sent to a different account after rotation or account disablement.
- **Vertex request validation** — Rejects unsafe project, location, model, and operation path segments, and rejects ambiguous image strings instead of treating arbitrary input as a GCS object.
- **SQLite build backups** — Uses the native SQLite online backup API so committed WAL pages are included before production builds; retains only the newest pre-build backup.
- **Packaging side-effect control** — Release packaging installs CLI dependencies with lifecycle scripts disabled, preventing runtime downloads during artifact validation.

## Tests & Verification

- Full Vitest suite: **272 files passed, 13 skipped; 3145 tests passed, 82 skipped**.
- Release-hardening focused suite: **5 files passed; 54 tests passed**, covering Cline envelope handling, video adapters, account-bound polling, video model filtering, and database migrations.
- Deployment/database regression tests: **3 files passed; 19 tests passed**; the broader provider/deployment focused run passed **8 files and 79 tests**, covering atomic release validation, rollback selection, persistent DB paths, ACL/provider behavior, and custom provider routing.
- Production build (`pnpm run build`) completed successfully with TypeScript verification, 139 generated pages, native `better-sqlite3`, WAL-safe pre-build backup, and `no-undef` lint clean; the backup completes synchronously before `next build` starts.
- Docker validation passed locally: `docker build --check .` and full `docker build -t vansrouter:release-readiness-check .`; the image build verified native `better-sqlite3`. Application-level migration tests preserved legacy settings and database state; Docker-volume migration remains CI/integration coverage, not a live production claim.
- ESLint completed with exit code 0; the repository reports 231 warnings and 0 errors.
- CLI tarball validation and clean temporary extraction smoke test passed, including bundled server startup, SQLite creation, and legacy `db.json` migration.
- `git -c core.whitespace=cr-at-eol diff --check` and release pre-tag validation passed locally; CRLF line endings are handled explicitly by the repository release gate. Live provider tests remain credential-gated and were not claimed as verified.

# v0.91.21 (2026-09-03)

## Features

- **Gemini 3.8 Flash Tiered Support & Parity** — Registered `gemini-3.8-flash` in Gemini registry and tiered variants (`gemini-3.8-flash-high`, `gemini-3.8-flash-medium`, `gemini-3.8-flash-low`) in Antigravity provider registry, CLI menus, and MITM tooling with exact 1M context / 64k output capabilities, pricing ($0.75/$3.75), and quota tracking gauges.
- **Media & Web Search Model Availability** — Resolved virtual and static model IDs for all webSearch (`ag/search`, `kimi/search`, `xai/search`, `gemini/search`, `glm/search`, `ollama-search/search`, `xquik/search`), webFetch (`/fetch`), and media providers across `/v1/models/web`, `/v1/models/info`, and ACL validation layers so media dashboard test cards execute without missing-model errors.
- **Atomic Bulk Custom Model Imports** — Added `addCustomModelsBulk` using atomic SQLite transactions for multi-model imports with deduplication and normalized bulk responses in `/api/models/custom`.
- **Antigravity Search Grounding Multi-Host Fallback** — Routed search grounding to `daily-cloudcode-pa` with automatic fallback to `cloudcode-pa` for resilience.

## Reliability & Security

- **Kiro Social OAuth Namespace & Poll Hardening** — Restricted `targetProvider` in social exchange to the `kiro` provider namespace to prevent connection hijacking, added exponential backoff / retry bounding on device polling network errors, and improved identity match safety.
- **Model Resolution Optimization** — Deduplicated media model resolution across connected, free, and fallback provider paths in `allowedModels.js`.
- **Responses Terminal Event Finalization** — Ensured usage statistics and request logs finalize cleanly when clients close on `response.completed` without trailing sentinels.

## Tests & Verification

- Full test suite verified: **265 test files passed, 13 skipped; 3069 tests passed, 82 skipped** (100% green).
- Production build (`npm run build`) completed cleanly with TypeScript verification.
- Code quality audits: `lint:undef` and `lint:reacthooks` clean.

# v0.91.20 (2026-08-31)

## Features

- **Model catalog refresh** — Added background synchronization from models.dev, expanded provider capability metadata, and registered new GLM, DeepSeek, Grok, Gemini, and Zed model coverage without blocking normal startup.
- **Antigravity web search** — Added Antigravity as a search provider, including provider routing, quota handling, image-size-to-aspect-ratio mapping, and Gemini 3.7 Flash tier support.
- **Xquik search** — Added Xquik search integration with validated provider options, SSRF-safe base URL handling, credential fallback for supported providers, and normalized unified search responses.
- **Zed provider** — Added Zed authentication, model routing, usage/quota tracking, and provider registry integration.
- **Grok CLI bulk import** — Added dashboard and OAuth support for importing multiple Grok CLI accounts.
- **Shared CLI endpoint presets** — Consolidated endpoint presets across CLI tool cards, including Codex, OpenCode, Kilo, Cline, Copilot, Claude, Droid, Hermes, Jcode, and OpenClaw.
- **Codex Spark quota tracking** — Added GPT-5.3-Codex-Spark quota-window tracking and reset-credit support.

## Reliability & Compatibility

- **CommandCode streaming** — Added in-stream error translation, response termination handling, and protocol helper extraction while preserving combo and account-fallback behavior.
- **Responses streaming** — Preserved usage when clients disconnect after terminal events, removed false disconnect logging, and restored passthrough `DONE` termination.
- **Ollama streaming** — Parses final unterminated NDJSON chunks instead of dropping the stream tail.
- **Claude compatibility** — Decloaks tool names for same-format streaming, defaults missing Claude tool types, and preserves provider-specific tool contracts.
- **MiniMax and OpenAI bridges** — Preserves images on matched transports and supports provider-specific reasoning formats.
- **Search failure isolation** — Prevents search-only provider failures from taking chat providers offline.
- **Database runtime** — Supports better-sqlite3 N-API prebuilds on Node 22+ and spreads query parameters correctly in the SQLite adapter.
- **Headroom and RTK** — Adds configurable compression timeout, format-safe/idempotent system prompt injection, and diagnostics before silent translation failures.
- **OAuth resilience** — Updates Cline refresh handling, CodeBuddy Intl OAuth wiring, provider probe timeouts, and undefined-provider guards.

## CodeBuddy

- **CodeBuddy Intl** — Added OAuth/device-code login, provider registration, model catalog parity, stream-only executor handling, and usage reporting.
- **Request preservation** — Keeps client `system` and `developer` instructions, preserves assistant/tool and multimodal content, converts only string user content to typed blocks, and avoids duplicate required system prompts.
- **Quota parsing** — Shares CN/Intl parsing, supports ISO and numeric timestamps, distinguishes malformed payloads from empty quotas, and separates recurring allowance from one-shot bonus packages.
- **Contract tests** — Added executor, quota, capability, and regression coverage for CN/Intl behavior.

## Frontend & Accessibility

- **Provider dashboard** — Added bulk Grok CLI import UI, refreshed provider/model screens, and improved quota presentation.
- **Token saver** — Updated cards and system-injection flows for current request formats.
- **UI robustness** — Improved responsive provider tables, endpoint controls, and model/tool configuration surfaces.

## Release Infrastructure

- **Multi-architecture Docker** — Added mandatory `docker/setup-qemu-action@v3` immediately before `docker/setup-buildx-action@v3`, preventing ARM64 native-module build failures and QEMU instruction stalls.
- **Container naming** — Standardized published GHCR image references to lowercase `ghcr.io/vanszs/vansrouter`.
- **Release validation** — Kept version, changelog, annotated-tag, npm artifact, SQLite smoke-test, and multi-architecture image gates explicit in CI/CD policy.

## Tests

- Full suite verified: **260 test files passed, 13 skipped; 3039 tests passed, 82 skipped**.
- Production build and TypeScript compilation passed.
- `lint:undef`, `lint:reacthooks`, and `git diff --check` passed.

# v0.91.12 (2026-08-25)

- **Multi-arch release CI hardening** — Added `docker/setup-qemu-action@v3` prior to `docker/setup-buildx-action@v3` in the release workflow to resolve ARM64 binfmt registration and prevent QEMU instruction stalls during multi-platform container builds.

# v0.91.11 (2026-08-25)

- **Grok 4.6 full capability & effort scaling** — Added first-class support for `grok-4.6` with regex effort matching (`/^grok-4\.[56](?:$|-)/`), 500k context window registration in provider capabilities, and virtual reasoning effort aliases (`xhigh`, `high`, `medium`, `low`).
- **Grok CLI subscription tier fallback order** — Prioritized authoritative subscription tier data returned by the `/v1/user` billing endpoint, with fallback to JWT token claims.
- **SSE streaming & buffer bypass** — Bypassed 8KB buffer peeking during active stream mode to achieve 0ms time-to-first-token (TTFT) and deterministic Claude billing cache headers.
- **Provider connection probe hardening** — Hardened the Blackbox connection test probe to evaluate `res.ok || res.status === 400` against canonical registry models, eliminating false-positive active status flags on region blocks.
- **Thinking format compatibility** — Registered `thinkingFormat: "openai"` for Bazaarlink and A6API providers to guarantee correct reasoning block delivery.
- **Frontend performance & accessibility** — Removed redundant external Google Font CDN stylesheet link to eliminate 1.2s+ render-blocking FCP delay, memoized O(N²) provider stats calculations during interval polling, optimized image loading with deferred preloading, fixed landing page contrast ratios, and removed dead SSR machine ID extraction.
- **OAuth & Upstream sync** — Added CodeBuddy-Intl OAuth support, Cursor machine ID deduplication precedence, and Codestral transport quirks.

# v0.91.10 (2026-08-19)

- **OpenAI Responses system prompt injection** — Injected Token Saver prompts (Caveman/Ponytail) into `body.instructions` instead of `input[]` for OpenAI Responses / Codex models, preventing `Unknown parameter: 'input[0].content'` (#106 / #2497).
- **Web fetch format routing** — Forwarded `format` parameter (`markdown`, `text`, `html`) to upstream web fetch providers (Jina Reader via `X-Respond-With`, Firecrawl via `formats`, Tavily via `format`).
- **Chat content part type standardization** — Standardized array content parts in Chat completions to `{ type: "text" }` instead of `input_text` for strict upstream providers (#3204).

# v0.91.9 (2026-08-19)

- **Local font bundling** — Bundled Material Symbols locally to eliminate external Google Fonts CDN dependency and removed the fragile `visibility: hidden` font-loading gate.
- **Sidebar changelog modal** — Replaced the external GitHub changelog link in the sidebar with an interactive modal popup matching the navbar experience.
- **Multi-language changelog action** — Added translations for 'Check new changelog' across all 30 supported language literal files.

# v0.91.8 (2026-08-18)

- **Empty reasoning stream recovery** — Emitted a synthetic text delta before stream completion across Gemini and Claude translators when models finish with only thinking content, preventing `APIEmptyResponseError` in AI SDK clients.
- **Search error isolation** — Prevented client input validation errors (HTTP 400 / 422) from triggering account lockouts or provider failovers.
- **Exa Search Playground** — Added interactive 1:1 request playground with coding presets, live cURL preview, and dual-mode JSON/SSE decoder.
- **Material Symbols i18n Guard** — Excluded icon font ligature containers from runtime text translation to prevent corrupted UI controls (#105).
- **Multi-channel Donate** — Configured built-in support for Saweria, Trakteer, and Ko-fi, and updated label to 'Donate Me' with full multi-language translations.

# v0.91.7 (2026-08-18)

- **Exa Search 1:1 Integration** — Full parameter mapping (`type`, `stream`, `numResults`, `category`, `userLocation`, `includeDomains`, `excludeDomains`, dates, `moderation`, `additionalQueries`, `systemPrompt`, `outputSchema`, `compliance`, nested `contents` with text/highlights/summary/livecrawl/subpages/extras), SSE stream response handling, and response metadata preservation.
- **Atomic Bulk Add Provider Connections** — Added `POST /api/providers/bulk` running in a single database transaction with per-batch validation and collision-safe account naming without billable probes on import.

# v0.91.6 (2026-08-17)

- **Kiro region routing** — Hardened commercial-region validation across executor, model catalog, OAuth, refresh, external IdP, and provider-test paths; rejected unsupported AWS partitions and duplicate regional fallbacks.
- **Kiro request recovery** — Kept retry instructions out of the rejected top-level `systemPrompt` field and expanded regression coverage.
- **Provider dashboard** — Reverted commit `3399f6d97c6ca3232baeb84eeeb1f7d975bb5225` per release decision.

# v0.91.5 (2026-08-16)

- **Release tag validation** — Validate the original annotated tag through a temporary ref after GitHub Actions checkout.
- **Release recovery** — Kept failed tags `v0.91.3` and `v0.91.4` immutable; prepared the next recovery release.

# v0.91.4 (2026-08-16)

- **Release tag validation** — Fixed annotated-tag detection after GitHub Actions resolves a tag checkout to its commit.
- **Release recovery** — Kept `v0.91.3` immutable after its gate failure and prepared the next valid release version.

# v0.91.3 (2026-08-16)

- **Release pipeline** — Hardened npm/GHCR promotion with immutable staging, pinned release tooling, global release serialization, and final promotion gates.
- **CLI artifact validation** — Validated the actual npm tarball for bundled `sql-wasm.wasm`, native SQLite exclusion, runtime startup, SQLite initialization, and legacy JSON migration without network access.
- **Release policy** — Added mandatory AI release rules for version alignment, changelog-last commits, annotated tags, deployment checks, and rollback recovery.

# v0.91.2 (2026-08-16)

- **Freebuff routing** — Updated base3 agent mapping, injected the required `end_turn` tool, added clearer upstream gate errors, and added Freebuff auth probing.
- **Freebuff proxy safety** — Enforced proxy-only egress, persisted pool fitness, skipped unhealthy pools, and failed closed when no valid pool exists.
- **Freebuff model assignment** — Added optional strict per-model account assignment in the dashboard and credential selector.
- **CLI SQLite runtime** — Fixed bundled WASM packaging, runtime module resolution, and native SQLite artifact leakage in published packages.

# v0.91.1 (2026-08-15)

VansRouter 0.91.1 introduces Gemini 3.7 tiered model support for Antigravity, comprehensive prompt caching and session affinity hardening, bulk proxy management, and dedicated quota lifecycle tools.

## Provider and model routing

- **Gemini 3.7 Flash support** — Added Antigravity `gemini-3.7-flash-high`, `gemini-3.7-flash-medium`, and `gemini-3.7-flash-low` mapped cleanly to upstream `gemini-3.7-flash-tiered`. Removed ambiguous plain alias while preserving explicit provider ACLs.
- **GLM updates** — Added `glm-5.3` to GLM Coding and GLM (China) provider registries.
- **Upstream provider adoption** — Integrated latest upstream provider updates (Clinepass, Venice, Muse Spark Web, and OpenCode Go transport declarations).
- **Prompt trigger sanitization** — Stripped competitive and identity prompt triggers (Claude, Hermes, Nous) to avoid upstream 429 and rate limit rejections.

## Caching and session affinity

- **Codex Responses cache accounting** — Preserved `input_tokens_details.cached_tokens` across Responses API stream conversions and request details extraction.
- **Tool-call session affinity** — Hardened `accumulateAssistantText` in `sessionManager.js` to extract `tool_calls` and function call arguments, ensuring consistent session hashing across multi-turn agent conversations.
- **Dashboard cache metrics** — Surfaced `Cache Hit Rate (%)` in usage overview cards and normalized input token breakdown calculation.
- **Universal Claude cache anchoring** — Ensured `anchorClaudeCache` executes across all passthrough Claude-format targets.
- **Connection affinity in chat** — Wired `x-connection-id` header to `getProviderCredentials` in chat routing to avoid cache-busting account rotation within a conversation thread.

## Dashboard and management

- **Codex 401 bulk delete** — Added batch action button on `/dashboard/quota` (under Codex filter) to bulk remove connections reporting `Usage API temporarily unavailable (401)` with confirmation and state reconciliation.
- **Proxy pool assignments** — Hardened per-button proxy pool assignment on provider connection rows, ensuring exact pool IDs are preserved, inactive pools are disabled, and UI state reflects authoritative API responses.
- **Performance** — Parallelized remote image prefetching using `Promise.all` during request translation.

## Verification

- Full Vitest suite: **243 test files passed; 2,845 tests passed; 13 skipped; 82 expected skipped/e2e**.
- Production standalone build and PM2 deployment verified on port 3003.
- Live Gemini 3.7 tiered execution verified (HTTP 200).

# v0.9.99 (2026-08-09)

VansRouter 0.9.99 hardens Qoder authentication, proxy-pool batch operations, OAuth callback handling, and SQLite fallback compatibility.

## Provider and runtime fixes

- **Qoder PAT authentication** — Centralized Personal Access Token exchange, short-lived job-token caching, concurrent request deduplication, user resolution, model validation, and upstream stream cancellation coverage.
- **OAuth lifecycle** — Hardened callback state matching, duplicate callback protection, stale-response rejection, and retry behavior across provider auth modals.
- **SQLite fallback** — Restored the legacy `better-sqlite3`/`node:sqlite` → `sql.js` fallback path for compatibility with older runtime behavior.

## Dashboard and maintenance

- **Proxy-pool batches** — Added sequential batch progress reporting, duplicate-input filtering, partial-failure accounting, and extracted batch orchestration helpers.
- **Cleanup** — Removed disabled `got-scraping` code and replaced the client-side UUID helper with the native Web Crypto API.

## Verification

- Full Vitest suite: **232 test files passed; 2,787 tests passed; 13 skipped; 19 expected failures**.
- OpenCode golden header suite: **176 tests passed**.
- `lint:undef`, `lint:reacthooks`, and production build passed.

# v0.9.97 (2026-08-08)

VansRouter 0.9.97 hardens production SQLite packaging and provider display resolution.

## Runtime reliability

- **Native SQLite in Docker** — Explicitly includes `better-sqlite3` and its runtime dependencies in the final image, preserving native multi-process SQLite instead of an unavailable production fallback.
- **Build-time SQLite smoke test** — The image build now fails immediately if the native driver cannot load and execute a query.
- **Release image verification** — CI verifies the published multi-platform manifest and runs a native SQLite query inside the pushed image.
- **Optional dependency install** — Docker builder explicitly installs optional dependencies required by native SQLite.

## UI consistency

- **Risk notice resolution** — Provider registry `RISK_NOTICE` tokens now resolve to the complete warning text on provider pages.

# v0.9.96 (2026-08-08)

VansRouter 0.9.96 resolves sidebar hierarchy, proxy fitness UI alignment, and OAuth device-code provider registration.

## UI and Sidebar updates

- **Proxy Fitness UI** — Polished layout spacing, paddings, tables, empty states, and select controls to match the dashboard design.
- **Sidebar hierarchy** — Grouped *Proxy Fitness* together with *Proxy Pools* under the *System* section for logical hierarchy.
- **Provider logos** — Added extension resolution for PNG-only provider icons (like `freebuff`, `grok-cli`, `venice`) to resolve 404 image errors.

## OAuth and provider integrations

- **OAuth Modal wiring** — Added `"freebuff"` to `deviceCodeProviders` list so device-code auth polling is initiated correctly.

# v0.9.95 (2026-08-08)

VansRouter 0.9.95 hardens GHCR release builds for bounded, reproducible delivery.

## CI/CD fixes

- **BuildKit cache reuse** — Switched intermediate-layer caching from GHCR registry export to the GitHub Actions cache backend with `mode=max`, avoiding a large registry cache manifest upload while retaining reusable `npm install` and build layers.
- **Multi-platform release image** — Retained `linux/amd64` and `linux/arm64` output for runtime compatibility.
- **Smaller Docker context** — Excluded tests, documentation, development tools, generated artifacts, and unrelated runtime files.
- **Reproducible Alpine install** — Removed unpinned `apk upgrade` from the runtime image build.

# v0.9.94 (2026-08-08)

VansRouter 0.9.94 hardens provider response identity, Kiro system-prompt injection, and Issue #98 security consistency.

## Provider and compatibility fixes

- **Client model echo** — Preserved the client-requested model through all response handlers instead of exposing only the upstream model ID.
- **Kiro token-saver prompts** — Injected default, Caveman, and Ponytail prompts into Kiro's native top-level `systemPrompt` field without rewriting conversation messages.
- **Stream compatibility** — Retained existing tool-call cleanup, zero-completion repair, and Gemini/Antigravity response parsing.

## Security and consistency

- **Issue #98** — Retained proxy-pool route authentication, DNS-aware SSRF validation, async validation contracts, forced-SSE usage handling, and no-login compatibility.

## Verification

- Full Vitest suite: **230 test files passed; 2,778 tests passed; 13 skipped; 19 expected failures**.
- Focused provider/Kiro suite: **4 test files passed; 233 tests passed**.
- `lint:undef`, `lint:reacthooks`, and production build passed.

# v0.9.93 (2026-08-08)

VansRouter 0.9.93 hardens proxy-pool administration, forced-SSE usage accounting, and settings-cache consistency.

## Security and consistency

- **Proxy-pool route authentication** — Added consistent dashboard authentication before database, credential, deployment, fitness, and outbound work across all proxy-pool handlers.
- **Forced-SSE usage fallback** — Preserved explicit zero token counts while accepting provider-style prompt/completion usage fields.
- **Cross-process settings invalidation** — Added durable `_meta` revision tracking with transaction-safe rollback behavior for settings updates and database imports.
- **DNS-aware SSRF validation** — Added async DNS resolution, private/mapped IP rejection, and pinned `guardedFetch` for server-side user-configured upstream model discovery. Edge relay guards remain dependency-free.
- **Async validation contract** — Updated SSRF callers and regression tests to await validation failures correctly.
- **No-login compatibility** — Route-level proxy-pool defense-in-depth preserves the configured `requireLogin=false` dashboard mode.

## Verification

- Focused issue #98 suite: **10 test files passed; 91 tests passed**.
- `git diff --check`: existing trailing-whitespace findings remain in pre-existing/issue-scope files; no whitespace cleanup performed.

# v0.9.92 (2026-08-07)

VansRouter 0.9.92 adds FreeBuff support and production-safe single-node proxy-pool fitness persistence.

## New features

- **FreeBuff provider** — Added device-code login, FreeBuff model registry, executor, usage reporting, provider UI integration, icon, and regression coverage.
- **Smart proxy-pool rotation** — Added provider/model-scoped pool fitness, cooldown-based failover, wildcard provider scopes, multi-pool selection, dashboard visibility, and manual clear controls.
- **Proxy transport coverage** — Preserved HTTP, Vercel, Cloudflare, and Deno proxy contracts while extending rotation and strict-proxy handling.

## Persistence and production hardening

- **Atomic fitness persistence** — Stored `(poolId, scope)` fitness records in a dedicated SQLite table with upsert/delete/clear operations instead of full JSON snapshot writes.
- **Restart-safe state** — Fitness state reloads from SQLite, survives process restarts, participates in database export/import, and is removed when a pool is deleted.
- **Single-node production contract** — Production now requires a native SQLite driver. Docker documentation defines one PM2 fork instance per persistent database volume; horizontal scaling requires shared database/backend support.
- **Awaited state transitions** — FreeBuff pool cooldown marks and clears complete before request retry/rotation decisions continue.

## Sources

- FreeBuff login host: <https://freebuff.com>
- FreeBuff session/usage endpoint: <https://www.codebuff.com/api/v1/freebuff/session>
- Implementation: `open-sse/executors/freebuff.js`, `src/lib/oauth/providers/freebuff.js`
- Proxy fitness implementation: `open-sse/services/proxyPoolFitness.js`, `src/lib/db/repos/proxyPoolFitnessRepo.js`
- Deployment contract: `DOCKER.md`, `.env.example`

## Verification

- Full project suite: **227 test files passed, 13 skipped; 2,768 tests passed, 19 expected failures, 82 skipped**.
- Targeted FreeBuff/proxy/DB tests: **31 tests passed**.
- `lint:undef`: clean.
- `lint:reacthooks`: clean.
- Production build: compiled successfully.

# v0.9.91 (2026-08-07)

VansRouter 0.9.91 republishes the corrected CLI package version after the initial 0.9.90 release workflow exposed a package-version mismatch.

## Fixed
- **CLI release version alignment** — Synchronized `cli/package.json` with the application version so the GitHub Release workflow publishes `vansrouter@0.9.91` instead of attempting to republish an existing npm version.

# v0.9.90 (2026-08-07)

VansRouter 0.9.90 is a large compatibility, provider, security, proxy, CLI-tool, usage-tracking, and runtime-hardening release. It incorporates the validated upstream/runtime work accumulated after `v0.9.80`, then adds the VansRouter-specific OpenCode contract fix and release-pipeline corrections.

## New features

### Provider and model support
- **Antigravity native image generation** — Added native image-generation capability and model registrations, including capability metadata and request handling for image models (`7dd8d755f`, `3ef88f1`).
- **Xiaomi MiMo TTS** — Added Xiaomi MiMo text-to-speech provider registration, model metadata, executor integration, handler routing, and unit coverage (`c570fe3`, `3f6f007`).
- **Claude Opus 5 for Kiro** — Added Claude Opus 5 model definitions and Kiro capability mappings (`bca5e75`, `a8a9960`).
- **New provider registry entries** — Added or synchronized API-compatible providers including `api-airforce`, `baidu`, `bazaarlink`, `bluesminds`, `codebuddy-intl`, `kilo-gateway`, `llm7`, `morph`, `poolside`, and `tencent`; refreshed provider registry generation and capability metadata (`de2da19`, `9c40604`, `13d5e1a`).
- **Provider catalog cleanup** — Removed stale/unreachable NVIDIA NIM models, refreshed AgentRouter model entries, added `kimi-k3` and `gpt-5.6-sol`, and removed obsolete `claude-opus-4-7` catalog data (`07c3dda`, `761056e`, `6c85974`).
- **Combo context-length controls** — Added configurable context-length settings for combos and wired the value through API, persistence, dashboard, and tests (`cbd6233`, `ca14053`).
- **No-auth provider rotation** — Added provider proxy-pool selector and rotation UI, including providers that have no configured connections, plus pure proxy-pool selection helpers (`f25d2b5`, `f6c8adf`, `18a8949`).
- **Named tunnels** — Added named Cloudflare tunnel configuration for custom domains, with persistence, lifecycle management, PID handling, and tests (`ccc9c66`, `e45bd73`).
- **Devin CLI** — Added Devin CLI provider support through an ACP stdio executor, CLI resolution, configuration route, provider icon, dashboard card, fixture, and executor tests (`72ec06a`, `d27d164`, `76edb83`).
- **Qoder PAT authentication** — Added end-to-end Personal Access Token connections, validation, PAT exchange deduplication, model refresh, and Qoder executor support (`9c9dd7b`, `d433c0b`, `1eb37db`).
- **Token saver controls** — Added token-saver settings, headroom reporting, PXPIPE integration hooks, and effective payload-savings reporting (`e42bac8`, `da8691f`).

### CLI tools and dashboard
- **OpenCode VansRoute contract** — Restored `VansRoute` as the canonical OpenCode provider key and model prefix. Legacy `9router` provider entries and model prefixes remain readable and migrate automatically on save.
- **OpenCode detection** — Fixed the dashboard/API mismatch where the card read `hasVansRoute` while the GET route only returned `has9Router`, making configured installations appear as "Not configured".
- **OpenCode reset and deletion** — PATCH and DELETE now recognize canonical and legacy provider/model prefixes, including explorer subagent configuration.
- **OpenCode safe writes** — Added HTTP(S) and model validation plus atomic temporary-file replacement, preventing an interrupted write from leaving `opencode.json` truncated (`96497a0`).
- **CLI lifecycle reuse** — Added shared CLI-tool lifecycle handling and updated Claude, Cline, Codex, Kilo, and OpenCode cards to share status/configuration behavior instead of duplicating lifecycle logic.
- **Dynamic compatible providers** — Restored the Apply flow for dynamically configured OpenAI- and Anthropic-compatible providers.
- **Claude Code context setting** — Added configurable maximum context-token support for Claude Code.
- **Provider statistics** — Restored dual-auth statistics, counted free-tier OAuth connections, and derived provider auth modes from the registry rather than duplicated UI assumptions (`ed4d033`, `d651415`, `0ea8105`).
- **Provider and endpoint UI** — Improved provider pages, model selectors, ACL provider lists, proxy-pool controls, quota rows, request details, TTS examples, and endpoint integration behavior.

## Runtime and provider fixes

### Cursor, Kiro, Antigravity, Kimchi, and Codex
- **Cursor model catalog fallback** — Non-success catalog responses now fail fast instead of falling through to a real HTTP/2 request that could hang until the test timeout.
- **Cursor transport resilience** — Adopted the upstream HTTP/2/Connect-RPC and model-resolution compatibility fixes, including safer protobuf handling, tool error handling, model refresh, and retry behavior (`0e9657f`, `9c40604`).
- **Kiro conversation canonicalization** — Added shared conversation normalization, tool-history handling, reasoning-effort mappings, thinking-level support, terminal-stream validation, and safer direct/API-key routing (`open-sse/translator/concerns/kiroConversation.js`, `open-sse/kiroEventStream.js`).
- **Kiro model compatibility** — Added and normalized Claude Opus 5 and GPT-5.6 model families, including dashed model identifiers and context-window metadata.
- **Kiro authentication** — Hardened hybrid authentication, canonical metadata, OAuth expiry handling, and regional/IdC session behavior (`1a2910e`, `471672d`, `13d5e1a`).
- **Antigravity request safety** — Removed unsupported `parametersJsonSchema` and stream-only fields before `v1internal` requests, preserved tool/message indexes, and hardened native image and OAuth flows (`cc229bc`, `27bcef3`, `0e9657f`).
- **Antigravity usage accounting** — Parsed Gemini/Antigravity SSE usage metadata, preserved cached tokens, counted tool calls toward completion usage, and fixed forced-SSE-to-JSON accounting paths (`27bcef3`, `41606a3`).
- **Kimchi OAuth and metadata** — Hardened hybrid auth, canonicalized user-agent/metadata handling, and added OAuth adapter coverage (`1a2910e`, `kimchi` test updates).
- **Codex compatibility** — Updated client-version headers, added refresh-aware model synchronization, preserved Responses formatting, handled fast-tier/capacity SSE, and retained GPT-5.6 Max/Ultra overrides.

### Translators, streaming, and usage
- **Translator cleanup** — Removed dead helpers, replaced unsafe/manual cloning with `structuredClone`, expanded thinking-pattern mappings, and centralized Kiro conversation handling (`eb0982e3`).
- **Claude translation** — Preserved image-only messages and tool/content structures, removed global header caching, and gated `anthropic-beta` by model.
- **Gemini translation** — Removed unsupported JSON Schema keywords, filled empty tool schemas after `$ref` removal, and preserved compatible tool/message payloads.
- **Streaming correctness** — Fixed stream passthrough parameters, zero-completion streams, tool-call-only usage, non-JSON SSE handling, duplicate terminal markers, and forced streaming for JSON clients.
- **Usage persistence** — Added or expanded DeepSeek, Grok CLI, Kimi, Antigravity, embedding, and stream usage handlers; preserved cached-token accounting and tool-call completion counts.
- **Grok quota handling** — Added quota-frame parsing and distinguished subscription free-usage exhaustion from short-lived rate limiting, preventing incorrect retry behavior.
- **Responses Lite tools** — Preserved Responses Lite tool payloads when routing through Chat-compatible providers.

## Security and boundary hardening
- **SSRF protection** — Hardened relay/proxy validation, including IPv6-mapped IPv4 handling, private-network checks, URL normalization, and safer proxy deployment routes (`ae8df6f`, `8ac631d`, `src/shared/utils/ssrfGuard.js`).
- **Reverse-proxy headers** — Sanitized forwarded host/protocol headers and restricted public API-host handling to configured values (`81babc9`, `0b26f3d`).
- **CLI resolution** — Guarded Devin/Qoder CLI resolution against unsafe or invalid executable paths and improved signal/timeout handling.
- **OAuth callback safety** — Preserved external `open` behavior on Windows so xAI/Grok refresh flows continue to work without unsafe local resolution.
- **API-key and ACL boundaries** — Included no-auth providers in ACL provider lists where appropriate, cached API-key validation safely, and retained provider/model access restrictions.
- **Input validation** — Strengthened provider validation, model lookup inputs, public-host configuration, and OpenCode URL/model inputs.

## Database, persistence, and infrastructure
- **Database schema version 4** — Bumped schema version, removed a duplicate column, added date-parsing guards, and introduced the combo context-length migration (`c2139f7`, `dc3a1de`).
- **Migration reliability** — Updated migration registration and SQLite/lowdb compatibility tests; preserved request-log configuration through `ENABLE_REQUEST_LOGS`.
- **Docker standalone output** — Updated Docker/Compose packaging, standalone asset copying, Tailscale binary bundling, host-socket support, and deployment proxy configuration (`f93abd9`, `786b301`).
- **Tailscale and Cloudflare lifecycle** — Improved process/PID management, successor process handling, named tunnels, and deployment configuration.
- **Performance** — Cached `validateApiKey` and proxy-pool lookups, replaced the UUID dependency with native `randomUUID`, and reduced avoidable dashboard/provider requests (`44af73e`).
- **Environment documentation** — Expanded `.env.example` for newly supported runtime, tunnel, proxy, and provider settings.

## Tests and engineering quality
- Added regression coverage for OpenCode settings, Xiaomi MiMo TTS, Antigravity OAuth, Kiro conversation canonicalization, Kimchi OAuth, Devin executor behavior, SSRF relay security, public hosts, ACL provider lists, provider catalog invariants, usage accounting, stream edge cases, combo context length, named tunnels, and DB migrations.
- Updated Vitest configuration so the repository test script always uses the project configuration, tuned concurrency, and decoupled UI-token tests from environment-specific values (`ca14053`).
- Removed dead translator helpers and stale provider artifacts; tightened no-undef and React Hooks lint coverage.
- Local verification recorded for this release: **223 test files passed, 13 skipped; 2,713 tests passed, 19 expected failures, 82 skipped**. Targeted OpenCode route tests: **4 passed**. No-undef and React Hooks lint: **clean**. Production build: **compiled successfully**.
- Cross-platform GitHub Actions matrix verified on **Ubuntu, macOS, and Windows with Node 22 and Node 24**.

## Release and compatibility notes
- The application and CLI package were aligned to the release version. The follow-up `0.9.91` release corrected the CLI package version exposed by the npm workflow after `0.9.90` (`7835afc`, `19b176f`).
- Existing installs retain their local SQLite data and config files. Legacy OpenCode `9router` entries remain readable; saving from the dashboard migrates them to the canonical `VansRoute` contract.


# v0.9.80 (2026-07-22)

VansRouter 0.9.80 incorporates merged Pull Requests (#55, #56, #57) adding Gemini 3.6 Flash / Flash-Lite / Pro support via Google Cloud Code host, classifying Grok CLI free-usage-exhausted 429s as daily quota, unwrapping Antigravity non-stream usage metadata, and optimizing code quality & timers.

## Features
- **Gemini 3.6 Flash Support** ([PR #55](https://github.com/Vanszs/VansRouter/pull/55)) — Added Gemini 3.6 Flash (High / Medium / Low) model tiers for Antigravity provider.

## Fixed
- **Grok Daily Quota 429** ([PR #56](https://github.com/Vanszs/VansRouter/pull/56)) — Classified `subscription:free-usage-exhausted` errors from Grok CLI as `daily_quota` instead of 60s rate limit.
- **Antigravity Usage Metadata** ([PR #57](https://github.com/Vanszs/VansRouter/pull/57)) — Unwrapped `response.usageMetadata` envelope in non-stream requests to prevent 0/0 token recordings in request details.

## Refactoring & Code Quality
- **Timer & Regex Optimization** — Replaced hand-rolled sleep timers with stdlib `node:timers/promises` and consolidated 429 regex patterns.

# v0.9.75 (2026-07-21)

VansRouter 0.9.75 introduces a materialized provider model catalog in SQLite (`cachedProviderModels`), parallelizes dynamic model resolution, switches dashboard pages to native direct fetching with `cache: "no-store"`, and adds background idle preloading for provider icons and font assets.

## Performance & Optimization
- **SQLite Materialized Model Catalog** — Created `cachedProviderModels` table (schema v2) for background non-blocking model catalog persistence and instant 1ms local DB queries.
- **Parallel Upstream Resolution** — Replaced serial `for..of` loop in `allowedModels.js` with `Promise.allSettled` to cut initial `/v1/models` load time from ~16s to ~2.5s and cached response time to 11ms.
- **ACL Deduplication** — Deduplicated `isProviderAllowed` and `isComboAllowed` evaluations per request via `Map` cache, reducing ACL overhead from 500+ calls to ~5 calls.
- **Native Direct Dashboard Fetching** — Replaced legacy ad-hoc `fetchCache.js` with native `fetch(url, { cache: "no-store" })` across dashboard pages for 100% real-time accuracy without manual refresh.
- **Icon & Font Asset Preloading** — Added `preloadProviderIcons` idle background preloader (`requestIdleCallback`) and preconnect font stylesheet links in `RootLayout`.

# v0.9.72 (2026-07-21)


VansRouter 0.9.72 fixes GitHub Actions CI/CD matrix build failures by exporting `getStaticProviderModels`, resolving `no-undef` lint errors, and aligning CI workflows with upstream v0.5.40 updates.

## Fixed
- **CI/CD Build Matrix** — Exported and imported `getStaticProviderModels` in `open-sse/config/providers.js` and `src/app/api/providers/[id]/models/route.js` to eliminate `no-undef` lint errors during GitHub Actions workflow runs.
- **Workflow Reliability** — Aligned cross-platform build matrix runs across Node 22 and Node 24 runners on Ubuntu, MacOS, and Windows.

# v0.9.71 (2026-07-21)

VansRouter 0.9.71 registers two new AI providers (`ZenMux AI` & `TokenRouter`), updates `a6api` referral links, and bumps the version to 0.9.71.

## Features
- **ZenMux AI Provider (`zenmux`)** — Full registration for ZenMux AI (`https://zenmux.ai`) with OpenAI API compatibility, passthrough model support, and embeddings/image generation services.
- **TokenRouter Provider (`tokenrouter`)** — Full registration for TokenRouter (`https://www.tokenrouter.com`) with OpenAI API compatibility, passthrough model support, and embeddings/image generation services.
- **a6api Affiliate Link** — Configured custom referral URL (`https://a6api.com/?auth=register&aff=Ksbw`) for `a6api` provider registration.

# v0.9.70 (2026-07-21)

VansRouter 0.9.70 adds the new `a6api` provider with a curated selection of Top 5 models per provider family (GPT, Claude, Gemini, Grok, etc.), adopts critical upstream v0.5.40 Cursor HTTP/2 AgentService (`agent.api5.cursor.sh`) Connect RPC updates, aligns UsageStats table headers, and optimizes provider icon anti-spam caching.

## Features
- **a6api Provider** — Registration for `a6api` featuring top 5 curated models per brand family (GPT, Claude, Gemini, Grok, DeepSeek, Kimi) with OpenAI API compatibility and passthrough support.
- **Custom a6api Cooldown Logic** — Pure HTTP status code error handling (3s cooldown for transient/network errors; standard fallback for 401/402/404).
- **a6api Visual Branding** — Custom circular conic-gradient `A6` CSS icon for provider cards and dynamic topology maps.

## Adopted Upstream Updates (v0.5.35 → v0.5.40)
- **Cursor HTTP/2 Overhaul (`6994cd1f7`)** — Migrated Cursor IDE upstream from retired `api2.cursor.sh` to raw HTTP/2 Connect RPC `agent.api5.cursor.sh`, adding MCP tool calling, automatic `GetUsableModels`, and bumping client version to 3.12.17.
- **Codex Client Sync (`d587b2a48`)** — Updated Codex `client_version` headers and added refresh-aware model sync.
- **Kiro Reasoning Effort Mapping (`cef5dd4d6`, `eb00222c4`)** — Preserved `reasoning_effort` (`high`, `medium`, `low`) through OpenAI ↔ Kiro translation for GPT-5.6 models (`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`).
- **Kiro Stream Terminal Output Validation (`7c7fae395`)** — Added stream payload validation to prevent empty SSE emissions.
- **Translator `service_tier` Pass-through (`c97963c4f`)** — Passed `service_tier` field through OpenAI → Responses conversion.
- **Better-SQLite3 Array Binding Crash Fix (`4f48ab8c7`)** — Resolved parameter array binding crash in SQLite queries.
- **Alicode-Intl Split (`55628eea0`)** — Separated DashScope provider into Alibaba Coding Plan & Model Studio (`alims-intl`).
- **Grok Build Subagent Models (`e0ba66745`)** — Configured Grok Build subagent model selection presets.

## Fixed
- **PR #54 (Gemini RPM & Circuit Breaker)** — Classified Gemini generic per-minute RPM `resource_exhausted` error as a short 60s rate-limit backoff (avoiding 1-hour quota lock loops) and aligned Embeddings handler with `settings.circuitBreakerEnabled`.
- **UsageStats Table Alignment** — Fixed empty provider/model headers by synchronizing account column order and metadata aggregation.
- **Cursor IDE Compatibility** — Resolved Cursor 429 "Update Required" errors via Connect RPC HTTP/2 protocol adoption and version bump to 3.12.17.

# v0.9.63 (2026-07-19)

VansRouter 0.9.63 fixes the AgentRouter validation failures by implementing proper Claude CLI header spoofing during credential checks and validation probes.

## Fixed
- **AgentRouter Validation** — Added support for `agentrouter` validation in route handlers and `testUtils.js` using identical dynamic Claude CLI fingerprint headers.
- **Header Refactoring** — Unified Claude CLI header generation into a shared `buildAgentRouterHeaders` helper to avoid duplication and drift.

# v0.9.62 (2026-07-19)

VansRouter 0.9.62 restores the `prepublishOnly` lifecycle script to the CLI configuration to guarantee that the Next.js standalone server directory (`app/`) is always built and packaged during npm releases.

## Fixed
- **NPM Package Standalone Restoration** — Restored `prepublishOnly` build hook in `cli/package.json` to resolve missing standalone directory errors on global installations.

# v0.9.61 (2026-07-19)

VansRouter 0.9.61 fixes standalone Next.js server runtime issues in clean environments by including explicit dependencies (like `react`, `react-dom`, `node-machine-id`, and `ora`) in the CLI package structure.

## Fixed
- **CLI Runtime Dependencies** — Added `react`, `react-dom`, `node-machine-id`, and `ora` to `cli/package.json` to ensure clean global/local installations have standard runtime dependencies available.

# v0.9.60 (2026-07-19)

VansRouter 0.9.60 introduces granular settings controls for guards (Loop Guard, Circuit Breaker, Semaphore) in the Token Saver dashboard, extracts cleanCookie helper utilities, refactors the validation routes to isolate GraphQL payloads, and handles various robust toggle evaluations.

## Added
- **Guards & Shields Panel** — Added Loop Guard, Circuit Breaker, and Semaphore toggles to the Token Saver dashboard page.
- **Isolate Muse Spark Connection Validation** — Relocated Meta AI GraphQL query payloads from route handlers to their respective executor definitions.

## Fixed
- **Robust Toggle Evaluations** — Fixed boolean evaluations against SQLite integer formats (0/1) for circuit breaker, loop guard, and semaphore toggles.
- **Extracted cleanCookie Utility** — Unified cookie cleaning (sso, ecto_1_sess, __Secure-next-auth) into a shared `cookie.js` utility.

# v0.9.56 (2026-07-19)

VansRouter 0.9.56 restores the visibility of Web Cookie providers in the dashboard, allowing users to configure Meta AI Muse Spark Web cookie-based authentication, and rebases local customizations cleanly onto the latest upstream branch.

## Added
- **Web Cookie Section in Dashboard** — Added a dedicated "Web Cookie Providers" section to the main dashboard providers layout to display cookie-based providers (like Meta AI Muse Spark Web).
- **Muse Spark Web Support** — Restored local integration for Meta AI Muse Spark Web including provider definitions, executor routes, and thinking model selectors.

## Fixed
- **Rebase Customizations** — Resolved git branch conflicts by rebasing local commits onto origin/main, keeping `dompurify` dependencies, custom brand styling, and layout features intact.

# v0.9.55 (2026-07-19)

VansRouter 0.9.55 restores the CLI package scripts for NPM publishing, adopts upstream commits for Kimi dual-auth/flow animations/asset caching, and resolves packaging lints.

## Added
- **CLI Package Scripts** — Restored `build`, `pack:cli`, `publish:cli`, and `postinstall` to `cli/package.json` to ensure postinstall hooks (dynamic SQLite and tray runtime setup) execute during global npm installations.
- **Rename Protection Comment** — Added `comment_name` to `cli/package.json` warning future AI agents against renaming the package to `9router` (which breaks the global updater).
- **Virgin Sandbox Verification** — Verified plug-and-play local installation of the generated `.tgz` package inside a clean `/tmp` directory.

## Adopted from upstream
- **Kimi Dual-Auth (`68566f53d`)** — Integrated OAuth/API-key dual-auth connection, unified `"kimi-coding"` and `"kimi"`, and updated refresh token flows.
- **Flow Animation (`0513bf393`)** — Added dynamic router plasma flow animations to topology edges.
- **Icon & API Cache (`ccb0842d0`)** — Optimized model list page mounting and added a session-level 404 cache to prevent redundant icon spam.

## Fixed
- **Turbopack Dev Server CSS Warn** — Identified and documented the Next.js Turbopack CSS parser bug with Tailwind v4 (hex escape normalization failure on `--shadow-elev` inside `.shadow-[var(...)]`). Provided `npm run dev:webpack` as the recommended workaround for development.
- **Missing PropTypes in Topology** — Added missing `PropTypes` import in `ProviderTopology.js` to resolve eslint no-undef failures.
- **VansAI Branding Preservation** — Retained VansAI custom branding over upstream "9Router" logo updates in the topology layout.
- **WebP Icon Extension Support** — Configured `ProviderIcon` component to support both PNG and WebP formats dynamically.

# v0.9.51 (2026-07-19)

VansRouter 0.9.51 adopts all upstream `decolua/9router` commits from `v0.5.31` to `v0.5.35` and fixes critical packaging, translation, and reasoning leaks.

## Adopted from upstream (v0.5.31–v0.5.35)

### Features
- **Grok Imagine** — Grok video generation via `/v1/videos` endpoint + CLI command (`d6761c6fb`)
- **Grok Build setup** — CLI tool card and settings route for Grok Build (`70e8dc497`)
- **Kiro GPT-5.6 model family** — adds GPT-5.6 model slots to Kiro provider (`b94685b80`)
- **X-9Router-Token-Saver header** — per-request bypass header to skip token savers (`c9926897b`)
- **Thai language translation** — full 1389-key th.json + README.th.md (`0248dd534`)
- **Persian (fa) translations** — UI literals + README.fa_IR.md (`02ccdc2d2`)

### Fixes
- **bulk-add API keys** — no longer overwrites existing keys (`de680e789`)
- **anthropic-version header** — lowercase to prevent duplication on `/v1/messages` (`6acc3bb96`)
- **alicode-intl** — use DashScope compatible-mode endpoint so standard keys work (`8b9cac180`)
- **translator** — strip `client_metadata` when converting `openai-responses` to `openai` (`e567ba800`)
- **thinking** — send explicit `thinking:{type:adaptive}` alongside `output_config.effort` (`ba508f250`)
- **translator** — drop temperature for all Claude models (`9173c29b6`)
- **grok-cli** — surface `expiresAt` so proactive token refresh fires (`7dfb34666`)
- **grok-cli** — align Grok Build with current subscription protocol (`59b782823`)
- **models** — populate capabilities for live-catalog LLM models (`2629218b0`)
- **models** — list compatible provider models in `/v1/models` (`88a8c72d2`)
- **kiro** — improve direct session cache reuse (`9c58ba645`)
- **startup** — skip inactive background services on boot (`27b37705b`)

## Fixed (VansRouter-specific)
- **CLI Packaging (Issue #53)** — Added `"app"` and `"src"` back to the `files` array of `cli/package.json` so the Next.js production build is bundled, raising size from a broken `197 kB` back to a healthy `88.3 MB`.
- **Thinking Concerns ReferenceError** — Resolved `ReferenceError: Cannot access 'fmt' before initialization` in `open-sse/translator/concerns/thinkingUnified.js`.
- **GLM-5.2 Reasoning Leak** — Re-integrated the `effectiveCfg` logic in `thinkingUnified.js` to prevent reasoning leak on `agentrouter` when the client does not explicitly request thinking.
- **Kiro Auto Slot** — Added the missing `{ id: "auto", name: "Auto / Agent default", alias: "auto" }` mapping to Kiro's `defaultModels` in `src/shared/constants/cliTools.js`.
- **NPM Package Rename** — Renamed root package to `"vansrouter-app"`, tests package to `"vansrouter-tests"`, and CLI package to `"vansrouter"`.
- `open-sse/handlers/chatCore.js` — tambah import `extractThinking` dan definisi `reqTag` yang upstream referensikan tapi tidak dideklarasikan
- `open-sse/translator/request/openai-to-kiro.js` — tambah `import { randomUUID } from "node:crypto"`
- `src/app/api/v1/models/route.js` — inisialisasi `liveCapabilitiesById` dan `liveKind` dari hasil live resolver
- `src/app/api/providers/[id]/models/route.js` — ganti `getStaticProviderModels()` yang tidak ada dengan fallback `[]`

## Skipped (sengaja tidak diadopsi)
- Penghapusan ZCode provider — upstream menghapus ZCode; VansRouter tetap mempertahankannya
- Restore branding 9Router — upstream mengembalikan label UI 9Router; dilewati untuk menjaga branding VansAI

# v0.9.5 (2026-07-19)

VansRouter 0.9.5 hardens React-Doctor build diagnostics, optimizes `/masuk` page accessibility contrast, and adds a regression test for the `.9router` data directory and Docker volume persistence.

## Added
- **Database Paths Verification Test** — `tests/unit/database-paths-verification.test.js` asserts `dataDir.js` defines `APP_NAME = "9router"`, `db/paths.js` resolves to `DATA_DIR/db/data.sqlite`, and `docker-compose.yml` keeps the `9router-data` volume mount intact.

## Fixed
- **React-Doctor timer leaks** — `ConnectionRow.js` and `ConnectionsCard.js`: `setInterval(checkCooldown)` now only starts when `modelLockUntil` is set and is unconditionally cleared on unmount.
- **React-Doctor impure state updater** — `UsageTable.js`: `localStorage.setItem` moved out of `setExpanded((prev) => …)` into a dedicated `useEffect([expanded, storageKey])`.
- **React-Doctor abort cleanup** — `login/page.js`: `AbortController` and `timeoutId` hoisted outside `checkAuth` so `useEffect` cleanup reliably aborts fetch and clears timeout on unmount.
- **SSR crash — Language Switcher & Promo Modal** — both components now guard `createPortal(…, document.body)` behind a `mounted` state so the portal only runs after client mount.
- **`/masuk` accessibility contrast** — password label promoted from `font-medium` to `font-semibold text-text-main`; helper paragraph set to `text-sm` to satisfy Lighthouse AAA.

## Changed
- `doctor.config.json` — corrected `projects` target from `"vansrouter-app"` to `"9router-app"`; added `react-doctor/effect-needs-cleanup` to disabled rules (false positive on the conditional `setInterval` pattern).
- `package.json` and `cli/package.json` — version bump to `0.9.5`.

# v0.9.4 (2026-07-16)

VansRouter 0.9.4 fixes source-clone version detection and preserves Docker SQLite data across updates.

## Fixed
- **Version Update Detection** — checks the published `vansrouter` package instead of legacy `9router`.
- **Docker SQLite Volume Persistence** — preserves the `9router-data` volume name.


# v0.9.3 (2026-07-16)

VansRouter 0.9.3 replaces placeholder logos with official icons, aligns multi-name provider assets, removes redundant defaultModel input for custom compatible endpoints, and syncs upstream omnirouter provider additions.

## Added
- **Official WebP Icons** — Replaces 17+ empty placeholder assets with official high-quality logos for Databricks, GitLab, Weights & Biases, Bytez, Galadriel, PublicAI, DeepInfra, Venice, SambaNova, Snowflake, Upstage, AI21 Labs, Vercel, Venice, and Volcengine.
- **Provider Icon Aliasing** — Copies and maps Grok CLI (`grok-cli.webp`) to Grok Web, ClinePass (`clinepass.webp`) to Cline, MiMo Free (`mmf.webp`) to MiMo, and Perplexity Agent (`perplexity-agent.webp`) to Perplexity.

## Fixed
- **Docker SQLite Volume Persistence** — preserves the `9router-data` volume name; renaming it creates a new empty database volume without a Docker or application error.
- **Custom Endpoint API Key Form** — Removes the redundant and confusing `Default Model` field when adding API keys for custom OpenAI/Anthropic compatible endpoints.
- **Next.js Local Image Cache** — Clears dynamic image optimizer cache to force reload of updated provider icons.

## Changed
- Root and CLI package versions bumped to **0.9.3**.

# v0.9.1 (2026-07-11)

VansRouter 0.9.1 fixes the `content-blocked` fallback locking loop, aligns `agentrouter` headers dynamically to bypass WAF edge blocks (405), and includes recent fixes for Responses API compatibility, usage tracking, and CI/lint configurations.

## Added
- **AgentRouter Dynamic Wire Image** — Spoofs Claude Code SDK headers dynamically, matching dynamic user agent and lowercase version/beta headers, and appends `?beta=true` to bypass WAF edge blocks (405).

## Fixed
- **Content-Blocked Fallback Loop** — Prevents error status 400 containing `content-blocked` or `content_blocked` from locking the provider account. The moderation error is surfaced directly to the client instead of triggering endless fallback loops.
- **Responses API / Usage Tracking** — Fixes Responses API compatibility for AI SDKs and usage tracking for Antigravity/Gemini streaming responses.
- **CI & Linting** — Fixes pnpm v10 hoisting on CI runners and undef lint configurations.

# v0.9.0 (2026-07-11)

VansRouter 0.9.0 delivers a major sync with upstream v0.5.30, adds experimental PXPIPE token saver (multimodal prompt compression), integrates Perplexity Agent / Grok CLI / Featherless providers, and resolves critical packaging, environment, and streaming regressions.

## Added
- **Upstream v0.5.30 sync** — cherry-picks 23 upstream commits.
- **PXPIPE Token Saver** — experimental fifth token saver. Claude-format request bodies are rendered as dense PNGs via pxpipe-proxy, cutting input tokens by ~35-60%.
- **New Providers** — Perplexity Agent, Grok CLI (with OAuth device-code flow), and Featherless OpenAI-compatible presets.
- **Proxy Auto-Rotation** — strategy for unauthenticated providers.
- **Headroom Extras** — activation, uninstall UI, and interpreter auto-detection.

## Fixed
- **NPM Package Env Crash** — whitelisted swc-helpers underscore folders (`_`) and bundled `@next/env` inside `app/_nm` to avoid npm's default `node_modules` stripping.
- **SSE Streaming Batching** — disabled Next.js default compression (`compress: false`) to flush SSE chunks immediately to the client without buffering.
- **ZCode OAuth Flow** — restored missing ZCode/Z.ai configuration and helper functions from the merge.
- **Registry Index** — regenerated index to include all 124 local and custom providers.

# v0.8.9 (2026-07-09)

VansRouter 0.8.9 syncs the latest upstream v0.5.20 fixes, hardens production data-directory handling, and cleans up the remaining test/lint regressions.

## Added
- **Upstream v0.5.20 sync** — cherry-picks 9 upstream fixes into `dev`:
  - Headroom dashboard proxy through the Next.js app.
  - `CLAUDE.md` guidance for Claude Code.
  - Claude `max_tokens` vs thinking-budget reconciliation.
  - Kiro native system-prompt delivery and Opus 4.5/4.7/4.8 model slots.
  - Structured Anthropic block token counting.
  - JS-native git-log RTK filter.
  - VolcEngine Ark GLM-5 `max_tokens` clamping.
  - Kimi `reasoning_effort` normalization.
  - Upstream-aligned Caveman style rules.
  - Developer-message preservation in OpenAI Responses conversion.
  - MITM stale lock-file recovery on startup.

## Fixed
- **DATA_DIR smoke/temp guard** — `src/lib/dataDir.js` now refuses to use a temp/smoke directory (e.g. `/tmp/9router-data-smoke5`) when running in production or under PM2, falling back to the persistent `~/.9router` default. Prevents the "DB kosong" symptom when `.env` accidentally points at an ephemeral path.
- **useCircuitBreakers hook** — moves the async polling logic inside `useEffect` and adds a `cancelled` cleanup flag, eliminating the `react-hooks/set-state-in-effect` lint error introduced by the circuit-breaker dashboard UI.
- **Golden snapshot drift** — updates `golden-url-header` and `golden-request` snapshots after the ClinePass provider fix and upstream v0.5.20 translator changes.
- **Flaky 429 cooldown test** — widens the assertion tolerance for `resetsAtMs` so the test no longer fails on 1 ms timing drift.
- **ESLint ignore** — excludes generated `.next-cli-build/**` artifacts from linting.

## Changed
- Root and CLI package versions bumped to **0.8.9**.

## Verified
- `pnpm test` → 169 test files passed / 13 skipped / 2044 tests passed / 18 expected fail / 84 skipped.
- `pnpm lint` → 0 errors.
- `pnpm lint:undef` → clean.
- `pnpm lint:reacthooks` → clean.
- `pnpm run build` → build complete.
- `pm2 start .next/standalone/server.js --name 9router` → online, DB file `~/.9router/db/data.sqlite`.

# v0.8.8 (2026-07-08)

VansRouter 0.8.8 adds the first community-built dashboard enhancement and continues the `go-port` work in parallel.

## Added
- **Circuit breaker dashboard UI** — adds `CircuitBreakerBadge` to provider cards, live status polling, retry countdown, and manual reset. Includes `GET /api/providers/circuit-breakers` and `POST /api/providers/circuit-breakers/[name]/reset` (authenticated). Merged from fork PR [#17](https://github.com/Vanszs/VansRouter/pull/17) by @mahdiwafy.

## Go port (experimental)
- **Proxy-aware network layer** — ports connection-level proxy resolution, outbound proxy env management, proxy tester, and per-request proxy wiring. Merged from fork PR [#20](https://github.com/Vanszs/VansRouter/pull/20) by @mahdiwafy.
- **11 missing provider executors** — ports additional executors to Go. Merged from fork PR [#21](https://github.com/Vanszs/VansRouter/pull/21) by @mahdiwafy.
- **Dashboard handlers for proxy-pools, provider-nodes, and models** — replaces 21 stub routes with real SQLite-backed CRUD handlers. Merged from fork PR [#22](https://github.com/Vanszs/VansRouter/pull/22) by @mahdiwafy.

## Fixed
- **Contributors section in README** — adds a `contrib.rocks` badge so contributors remain visible while GitHub's forked-repo Insights graph shows no data.
- **README comparison table** — rewrites the Logic & Backend comparison to be architecture-focused and removes provider-specific selling points.

# v0.8.7 (2026-07-07)

VansRouter 0.8.7 is a focused patch release that fixes the broken ClinePass provider and welcomes two new community contributions.

## Added
- **ClinePass API-key authentication** — ports the upstream fix so ClinePass authenticates with an API key from `app.cline.bot/settings/api-keys` instead of the broken IDE-extension OAuth flow. Merged from upstream PR [#2332](https://github.com/decolua/9router/pull/2332) by @adentdk.
- **ClinePass response envelope handling** — unwraps `{success, data}` responses from the ClinePass/Vercel proxy and retries once on transient empty responses. Merged from upstream PR [#2332](https://github.com/decolua/9router/pull/2332) by @adentdk.
- **ClinePass thinking budget floor** — enforces a 4096 `max_tokens` floor on reasoning models so they do not return empty content. Merged from upstream PR [#2332](https://github.com/decolua/9router/pull/2332) by @adentdk.
- **Migration guide** — adds `docs/MIGRATION.md` with zero-downtime steps for migrating from 9Router to VansRouter, plus improved `docker-compose.yml` and `.env.example`. Merged from fork PR [#13](https://github.com/Vanszs/VansRouter/pull/13) by @mahdiwafy.

## Fixed
- **Migration 002 idempotency** — makes the `002-fix-empty-allowed-lists` migration safe for pre-ACL legacy databases by checking `PRAGMA table_info(apiKeys)` before each `UPDATE`. Merged from fork PR [#12](https://github.com/Vanszs/VansRouter/pull/12) by @mahdiwafy.
- **ClinePass model aliases** — shortens exposed model IDs from `cline-pass/<model>` to `<model>` while preserving the upstream-prefixed ID internally.
- **ClinePass icon** — aligns the ClinePass dashboard icon with the Cline provider (`smart_toy`).

## Verified
- `pnpm test tests/unit/clinepass-provider.test.js` → 5/5 passed.
- `pnpm run build` → build complete.

# v0.8.6 (2026-07-05)

VansRoute 0.8.6 combines the latest VansRouter fork improvements with upstream enhancements from `decolua/9router`, reshaping everything into a faster, more personal AI gateway. Changes are listed by author so every contributor is visible.

## Added
- **API key secret management and directory handling** — improves how API-key secrets are stored and resolved, plus fixes directory handling for data paths. Merged from fork commit `c5171b47` by **@29nls**.
- **Cache invalidation after key creation** — `EndpointPageClient` now refreshes its cache after a new API key is created so the new key appears immediately. Merged from fork commit `c5171b47` by **@29nls**.
- **Standalone instrumentation import fix** — adds a build-time fix so the standalone output loads instrumentation correctly. Merged from fork commit `c5171b47` by **@29nls**.
- **ClinePass provider support** — new provider registration with OAuth flow and model discovery. Merged from upstream commit `f1003019` by @sternelee.
- **Codex auto-ping scheduler** — generalizes the existing Claude auto-ping so it also keeps Codex's 5-hour session window warm after a reset. Merged from upstream commit `7d7b5006` by @Emirhan.
- **Codex reset-credit inspector** — read-only endpoint and service that expose how many Codex rate-limit reset credits remain and when they expire. Merged from upstream PR [#2290](https://github.com/decolua/9router/pull/2290) by @raflyazf.
- **Cached-token cost tracking** — surfaces `cached_tokens` and `cache_creation_input_tokens`, and corrects cost math so cache-creation tokens are not double-counted. Merged from upstream PR [#2209](https://github.com/decolua/9router/pull/2209) by @hodtien.
- **Xiaomi TokenPlan region selector** — region-aware connection setup, improved key validation, and multi-connection support for compatible providers. Merged from upstream PR [#2251](https://github.com/decolua/9router/pull/2251) by @MiQieR.
- **NVIDIA model expansion** — adds newer models and capabilities for the NVIDIA provider.
- Regression tests for Claude foreign-thinking passthrough, Kiro regional IdC routing, GLM/fireworks repeated tool-call IDs, ClinePass, Xiaomi multi-connection, and cached-token cost.

## Fixed
- **DATA_DIR import path** — corrects the import path used for `DATA_DIR` so database/data resolution stays consistent. Merged from fork commit `c5171b47` by **@29nls**.
- **GitBook Pages deployment workflow** — updates the GitHub Pages deployment configuration so the documentation site publishes reliably. Merged from fork commit `81ca1ff0` by **@29nls**.
- **GitBook Pages content-write permission** — adds the `contents: write` permission required by the GitBook Pages deployment job. Merged from fork commit `81ceafc4` by **@29nls**.
- **Claude foreign-thinking passthrough** — drops non-user-facing `thinking` signatures in passthrough mode so downstream clients never receive unexpected content blocks. Merged from upstream commit `47ee418a` by @decolua.
- **Kiro regional IdC auth** — routes Kiro Identity Center authentication to the correct regional CodeWhisperer surface and drops an invalid placeholder ARN. Merged from upstream PR [#2297](https://github.com/decolua/9router/pull/2297) by @lossless1.
- **Headroom tool-history safety** — skips unsafe response entries when building tool history for providers that need headroom. Merged from upstream issue [#2132](https://github.com/decolua/9router/issues/2132) by @Sutarto Jordan Chrisfivo.
- **OpenCode Go GLM tool-call ids** — prevents repeated or malformed tool-call identifiers when using GLM models through OpenCode. Merged from upstream commit `65d0fd56` by @decolua.
- **CodeBuddy-CN bonus packs** — bonus packs are now shown as one-time purchases instead of monthly-replenishing plans. Merged from upstream commit `9524411c` by @decolua.
- **CodeBuddy-CN empty tool_calls** — strips empty `tool_calls` arrays so reasoning streams remain intact. Merged from upstream commit `a93958ea` by @decolua.
- **Kiro Claude Sonnet 5 support** — adds the new Sonnet 5 model slot for Kiro. Merged from upstream PR [#2264](https://github.com/decolua/9router/pull/2264) by @SemonCat.
- **Streaming request-detail deduplication** — shares a single `streamDetailId` between placeholder and final usage rows so the database upsert merges correctly instead of creating duplicates. Merged from upstream commit `c479fc9a` by @Qin Li.

## Changed
- The legacy `claudeAutoPing.js` service has been replaced by a generalized `quotaAutoPing.js` service. The existing `claudeAutoPing` settings key is preserved, so current configurations continue to work.

## Verified
- `pnpm test` → 170 test files passed / 13 skipped / 2040 tests / 0 failures.
- `pnpm run build` → build complete.
- `pm2 start .next/standalone/server.js --name 9router` → online on port 3003.

## Install
```bash
npm install -g vansrouter
# or pull the image
docker pull ghcr.io/vanszs/vansrouter:0.8.6
```

# v0.8.4 (2026-07-03)

Hotfix for Antigravity streaming failures. Ports two upstream `decolua/9router` fixes that caused `API Error: Content block not found` / `API returned an empty or malformed response (HTTP 200)` on Antigravity models.

## Fixed
- **Antigravity/Gemini → Claude tool-call stream state collision** (`open-sse/translator/response/gemini-to-openai.js`):
  - `geminiToOpenAIResponse()` was pre-populating the shared `state.toolCalls` map, which the downstream `OpenAI → Claude` translator also uses for Claude `content_block_start` metadata.
  - When a response contained a `functionCall`, Claude deltas were emitted without a matching `content_block_start`, causing clients to crash with `Content block not found` over an HTTP 200 stream.
  - Fix: keep Gemini bookkeeping in a separate `state.geminiToolCallCount` counter.
  - Upstream reference: `decolua/9router` [#2225](https://github.com/decolua/9router/issues/2225), [#2248](https://github.com/decolua/9router/pull/2248).
- **Antigravity executor drops empty `parts` after thought filtering** (`open-sse/executors/antigravity.js`):
  - After stripping `thought`-only / `thoughtSignature`-only parts, a content entry could be left with `parts: []`.
  - Google `v1internal` rejects empty `parts` arrays with `400 INVALID_ARGUMENT`; the Antigravity client surfaces this as a malformed response.
  - Fix: filter out any content entry whose `parts` array becomes empty after transformation.
  - Upstream reference: `decolua/9router` [#2191](https://github.com/decolua/9router/issues/2191).

## Tests
- Added regression test: `Antigravity → Claude` tool-call streaming asserts that `input_json_delta` carries a valid Anthropic block index.
- Added regression test: Antigravity executor strips content entries that end up with empty `parts`.
- Updated `tests/translator/claude-kiro-direct.test.js` to assert `jsonDelta.index` is defined.

## Verified
- `pnpm test --run tests/translator/` → 324 passed / 18 expected fail / 28 skipped.
- `pnpm test --run tests/unit/` → 1657 passed / 49 skipped.
- `pnpm run build` → build complete.

## Install
```bash
npm install -g vansrouter
# or pull the image
docker pull ghcr.io/vanszs/vansrouter:0.8.4
```

# v0.8.3 (2026-07-02)

Maintenance release that fixes the `npm run dev` startup error, hardens legacy database upgrades, and cleans up bundling/standalone edge cases.

## Added
- **Database migration 003** (`src/lib/db/migrations/003-add-allowed-lists-columns.js`): idempotently adds `allowedProviders`, `allowedCombos`, and `allowedKinds` columns to the settings table for databases created before these ACL fields were introduced. Fixes the `no such column: allowedProviders` login error on legacy installs.
- **Long-lived cache headers** (`next.config.mjs`): provider icons and `/_next/static` assets are now served with `public, max-age=31536000, immutable`.

## Fixed
- **`npm run dev` better-sqlite3 `fs` error** (`src/instrumentation.js`, `src/sse/services/kimchiQuotaReactivation.js`):
  - Force `runtime = "nodejs"` and skip instrumentation work in development so webpack does not bundle server-only code.
  - Inline `buildKimchiQuotaReactivatedUpdate` to cut the import chain into the provider registry (which pulls in Node built-ins like `os`).
  - Use `/* webpackIgnore: true */` with a relative path for the `localDb` dynamic import so `better-sqlite3` stays out of the dev webpack bundle.
- **SearXNG test timeouts** (`tests/unit/all-endpoints-robust.test.js`): skip the SearXNG reachability test when no local instance is running at `127.0.0.1:8888`, preventing 5-second hangs on most dev machines.
- **Version snapshot** (`tests/translator/__snapshots__/golden-url-header.test.js.snap`): regenerated for `VansRouter/0.8.3`.
- **Build / standalone edge cases** (`6220e12d`):
  - `@swc/helpers` bundling fix.
  - Windows standalone EPERM symlink handling (`scripts/fix-standalone-symlinks.cjs`).
  - DB safety backup before builds.
  - Provider pagination fix.
- **Provider page lint** (`06ba55e2`): removed an unused `eslint-disable` directive.

## Changed
- **Version bump**: `package.json` and CLI `package.json` moved to `0.8.3`.

## Tests
- Full suite: **1979 passed, 18 expected fail, 77 skipped** (run on `dev` before merge).
- Note: `tests/unit/mark-account-unavailable-429.test.js` is intermittently flaky when the whole suite runs (1 ms timing drift on a 90 s cooldown); it passes in isolation and is unrelated to this release.

## Verified
- `pnpm lint:undef` → clean.
- `pnpm lint` → 0 errors (474 pre-existing warnings).
- `pnpm run build` → build complete.
- `npm run dev` → starts without the `Can't resolve 'fs'` error.

## Install
```bash
npm install -g vansrouter
# or pull the image
docker pull ghcr.io/vanszs/vansrouter:0.8.3
```

# v0.8.0 (2026-07-01)

Major provider expansion + resilience improvements. This release syncs AgentRouter and Kimchi catalogs with OmniRoute, ports 22 additional OpenAI-compatible API-key providers, hardens combo/account-fallback abort handling, and adds per-provider resilience profiles.

## Added
- **22 new providers** ported from OmniRoute (`open-sse/providers/registry/`):
  `ai21`, `alibaba`, `baseten`, `bytez`, `codestral`, `databricks`, `deepinfra`, `friendliai`, `galadriel`, `gigachat`, `heroku`, `llamagate`, `nanogpt`, `nscale`, `ovhcloud`, `predibase`, `publicai`, `sambanova`, `snowflake`, `upstage`, `volcengine`, `wandb`.
  All are simple OpenAI-compatible, API-key (`bearer`) providers using the default executor.
- **Provider validation test** (`tests/unit/omniroute-ported-providers.test.js`): asserts every ported provider is registered exactly once, has the required registry shape, builds into `PROVIDERS`/`PROVIDER_MODELS`, and has unique model ids.
- **Provider resilience profiles** (`open-sse/config/providerProfiles.js`): per-auth-category thresholds/windows/cooldowns (`oauth`/`apikey`/`local`) with environment overrides for large pools.
- **Combo per-target timeout + client-signal propagation** (`open-sse/services/combo.js`, `src/sse/handlers/chat.js`, `open-sse/config/runtimeConfig.js`): each combo target is now raced against `COMBO_TARGET_TIMEOUT_MS` (default 30 s) and aborted on timeout or client disconnect.
- **Account semaphore immediate cleanup** (`open-sse/services/accountSemaphore.js`): switches from 5-minute idle cleanup to immediate cleanup.
- **Circuit-breaker window-aware failure counting** (`open-sse/utils/circuitBreaker.js`): opt-in `failureWindowMs` for sliding-window counting.
- **Quota Tracker per-model filter** (`src/app/(dashboard)/dashboard/usage/components/ProviderLimits/`): compact provider dropdown + model filter for multi-model providers (`antigravity`, `gemini-cli`).

## Changed
- **AgentRouter/Kimchi catalog sync** (`open-sse/providers/registry/agentrouter.js`, `open-sse/providers/registry/kimchi.js`, `open-sse/providers/shared.js`):
  - AgentRouter models: `claude-opus-4-6`, `claude-opus-4-7`, `claude-opus-4-8`, `glm-5.2`, `gpt-5.5`.
  - Kimchi models: `kimi-k2.7`, `minimax-m3`, `nemotron-3-ultra-fp4`, `deepseek-v4-flash`.
  - AgentRouter Claude CLI spoof headers synced with OmniRoute (`claude-cli/2.1.195`, `X-Stainless-Runtime-Version: v24.3.0`, full `anthropic-beta` list).
- **Account fallback** (`open-sse/services/accountFallback.js`): now reads profile-specific `providerFailureThreshold`, `providerFailureWindowMs`, and `providerCooldownMs`.
- **Handlers** (`src/sse/handlers/chat.js`, `tts.js`, `search.js`, `imageGeneration.js`, `fetch.js`): pass per-combo `targetTimeoutMs` and `queueDepth` into `handleComboChat`.

## Fixed
- **Client-abort fallback loop** (`src/sse/handlers/chat.js`, `open-sse/handlers/chatCore.js`): client disconnect now short-circuits the account fallback loop and propagates to upstream fetches via `streamController.abort()`.

## Tests
- Full suite: **1963 passed, 18 expected fail, 75 skipped**.
- New tests: `tests/unit/combo-error-paths.test.js`, `tests/unit/provider-resilience-profiles.test.js`, `tests/unit/account-semaphore.test.js`, `tests/unit/omniroute-ported-providers.test.js`.
- Snapshot churn: `tests/translator/__snapshots__/golden-url-header.test.js.snap` regenerated for all providers.

## Verified
- `pnpm lint` → 0 errors.
- `pnpm test` → 1963 pass / 18 expected fail / 75 skip.
- `pnpm run build` → build complete.

## Install
```bash
npm install -g vansrouter
# or pull the image
docker pull ghcr.io/vanszs/vansrouter:0.8.0
```

# v0.7.8 (2026-06-30)

Hotfix for GHCR Docker installs. Users who ran `ghcr.io/vanszs/vansrouter:0.7.7` (or tried to create an API key in the dashboard) saw repeated `Error: API_KEY_SECRET environment variable is required` errors thrown from `src/shared/utils/apiKey.js:6`.

## Fixed
- `Dockerfile`: set `ENV API_KEY_SECRET=vansrouter-dev-default-change-me-in-production` so GHCR installs work out-of-the-box. Operators running production deployments should override with `-e API_KEY_SECRET="$(openssl rand -hex 32)"` at `docker run` time to invalidate any API keys minted with the default secret. Without this env var, the key generation path (`generateCrc` uses HMAC-SHA256 with the secret) throws and the keys POST handler returns 500.
- **Not a code bug** — the JS code is correct in throwing; the issue was a missing Dockerfile default. Pure configuration fix.
- **Client-abort loop bug** (`src/sse/handlers/chat.js`, `open-sse/handlers/chatCore.js`): when a client disconnected mid-request (or a coding-agent aborted), the account fallback loop in `handleSingleModelChat` kept cycling through accounts and re-hitting a dead upstream (e.g. CastAI returning HTTP 500), feeding the provider circuit breaker with probe requests that never recovered. The loop never checked `request.signal.aborted`, and `handleChatCore`'s `streamController` was not linked to the client's abort signal, so in-flight upstream fetches survived the disconnect. Now the fallback loop short-circuits with HTTP 499 as soon as the client aborts, and the client abort signal is forwarded to `streamController.abort()` to cancel pending upstream fetches.

## Verified
- `pnpm test` (full) → 1879 pass + 1 pre-existing flaky timing failure (`tests/unit/mark-account-unavailable-429.test.js` off-by-1ms in 90s cooldown — confirmed intermittent).
- `pnpm run build` → build complete (no-undef lint: clean).
- `pnpm lint:undef` → clean.
- `pnpm test tests/unit/circuit-breaker.test.js` → 15/15 pass.
- `pnpm test tests/unit/mark-account-unavailable-429.test.js` → 6/6 pass.

## Install
```bash
npm install -g vansrouter
# or pull the patched image
docker pull ghcr.io/vanszs/vansrouter:0.7.8
```

# v0.7.7 (2026-06-30)

Sync of upstream `decolua/9router` bug-fix batch onto the VansRouter fork, plus two repo-maintenance chores. No source-code regressions vs. v0.7.6.

## Fixed
- **translator**: preserve `cache_control` when `collapseTextParts` would otherwise drop it (`c0bd3e0d`).
- **translator**: map mid-conversation `system` message to `user` in the Claude response stream (`5f6f0b95`).
- **translator / responses**: handle `response.done` terminal events correctly (`b970c143`).
- **kiro**: replace missing `uuid` dep with `node:crypto.randomUUID()` (`89cb9763`).
- **kiro**: strip leaked `<thinking>` tags from the content stream (`e985f1e0`, #2158).
- **headroom**: translate `openai-responses` input through OpenAI before compression so non-OpenAI providers don't see Responses-only fields (`96411bb4`).
- **headroom**: skip unsafe Responses tool history (`e0512cf1`, #2132).
- **antigravity**: strip `deprecated`/`readOnly`/`writeOnly` from tool schemas before sending to Gemini (`26fd991b`, `4a80c16e`).
- **alicode**: preserve `cache_control` for DashScope providers (`199e3f67`, #2069).
- **kilocode**: expose full gateway catalog in the combo model picker (`30a69fa7`).
- **gemini**: backfill `thoughtSignature` and suppress `stream done sent` errors (`2d9294c2`).
- **gemini**: normalize `contents` to prevent `400 invalid_argument` from upstream (`bdaf57f1`, #2192).
- **OpenCode Go**: fix GLM routing (`a6a7bdbe`).
- **tray**: make Windows context menu DPI-aware so the icon renders crisp on high-DPI displays (`71329cc0`).
- **token-saver**: switch to full-width card layout (`31321e57`).
- **capabilities**: refine Qwen vision/video and thinking model patterns (`04c3e4a6`).

## Tests
- Update `tests/translator/__snapshots__/golden-url-header.test.js.snap` to the v0.7.6 snapshot (`8c3258ec`).
- New regression tests: `tests/unit/alicode-cache-control-2069.test.js`, `tests/unit/kiro-thinking-strip.test.js`, plus updates to `tests/unit/openai-responses-terminal-event.test.js`.

## Docs
- `AGENTS.md`: add a new **"Release Pipeline Rules (MANDATORY)"** section with three rules learned from the v0.7.5 → v0.7.6 cycle: (1) push merge to `origin/main` before pushing a release tag, otherwise `check-branch` sets `is-main=false` and the publish jobs are silently SKIPPED; (2) verify `npm`/`GHCR` artifacts immediately after pushing a tag — never trust the workflow's overall `success` conclusion alone; (3) never edit a source file with duplicate declarations of the same import (`runtime.js` once had `import { readFileSync, existsSync } from "node:fs"` twice and Next.js webpack rejected it).

## Chore
- Untrack `.kimchi/docs/lighthouse-reports/` (20 generated HTML/JSON files) from git. These are one-time lighthouse audit artifacts that were inflating the repo's HTML language percentage to 52.5%; now that `.kimchi/` and `.understand-anything/` are in `.gitignore`, the local copies remain on disk for reference but won't be re-committed.

## Verified
- `pnpm test tests/unit/runtime-detect.test.js` → 24/24 pass.
- `pnpm test` (full) → 1847 pass + 14 pre-existing `tests/unit/all-endpoints-robust.test.js` 401-Invalid-API-key failures (confirmed pre-existing on `main` before this release; not a regression).
- `pnpm run build` → build complete (no-undef lint: clean included).
- `pnpm lint:undef` → clean.

## Install
```bash
npm install -g vansrouter
```

# v0.7.6 (2026-06-30)

Hotfix release. v0.7.5 was published as a tag (a03d07d0 → fae6fa1c → 68e53b4e) but the auto-generated release workflow run (run 28419859527) failed at the webpack/parse stage of `next build` because `src/shared/utils/runtime.js` accidentally declared the same `import { readFileSync, existsSync } from "node:fs"` twice on lines 1 and 3. As a result neither the Docker image nor the npm package was published. This release removes the duplicate import and republishes with version 0.7.6.

## Fixed
- Remove the duplicate `import { readFileSync, existsSync } from "node:fs"` at the top of `src/shared/utils/runtime.js`. Without the fix, Next.js webpack rejects the module with `Module parse failed: Identifier 'readFileSync' has already been declared` and the entire release pipeline (GHCR image build + npm publish) fails.

## Verified
- `pnpm test tests/unit/runtime-detect.test.js` → 24/24 pass.
- `pnpm run build` → build complete (no-undef lint: clean included).
- `pnpm lint:undef` → clean.

## Install
```bash
npm install -g vansrouter
```

# v0.7.5 (2026-06-29)

Auto-update flow now detects the runtime (PM2, systemd, screen, tmux, Docker, or plain foreground) and offers a one-click Update & Restart button when a process manager is present. Running under PM2/systemd/screen/tmux, the npm install + restart happens in a detached child process spawned before exit, so the user no longer has to manually copy the command and re-run the binary.

## Added
- New helper `src/shared/utils/runtime.js` exporting `detectRuntime()` and `updateAndRestartCommand(runtime, pkg)`. Priority: pm2 > systemd > tmux > screen > docker > direct. Each runtime returns a tailored install+restart command; `direct` returns null so the original copy-and-restart UI stays in place.
- `/api/version/shutdown` reads an optional `{packageName, mode}` body. In `auto` mode (default) it spawns the detached install+restart child before exiting when the detected runtime supports it; otherwise it falls back to the original shutdown flow.
- `/api/version` response now includes `runtime`, `canAutoRestart`, and `installCommand` fields so the Sidebar can adapt its UI without hardcoding the package name.
- Sidebar UI shows the detected runtime (e.g. `Runtime: pm2 - auto-restart supported`) and renames the button to `Update & Restart` when auto-restart is available. The install-command copy target switches to the runtime-specific command.

## Fixed
- `GITHUB_RAW_PKG` was reading `main` but we push releases to `dev` (per user instruction not to push to main), so the Sidebar always reported `github_behind_npm` after a publish. Now points to `dev` so the comparison reflects what we actually released.

## Changed
- `README.md` + `cli/README.md` install commands corrected: Docker mount now points to `~/.9router:/app/data` (was `vansrouter-data:/home/node/.vansrouter`), port aligned with Dockerfile (`-p 20128:20128`), PM2 `--name vansrouter` (was `vansroute`), and a port-clarification note added.
- `donateUrl` cleared (was pointing to upstream `9router.com`). `DonateModal` now handles an empty donateUrl gracefully (`Donate is not configured.`).
- `.gitignore` now excludes `.kimchi/` and `.understand-anything/` so future tooling generations don't clutter the repo.
- `DonateModal` react-hooks `set-state-in-effect` regression fixed by wrapping synchronous `setFetchState` in `Promise.resolve().then()`.
- `tests/translator/__snapshots__/golden-url-header.test.js.snap` regenerated for the new `VansRouter/0.7.5` User-Agent, `vansrouter` `X-CLIENT-TYPE`/`X-Msh-Platform`, and `0.7.5` `X-CLIENT-VERSION`/`X-CORE-VERSION`.
- `.kimchi` (12M) and `.understand-anything` (5.3M) tooling artifacts committed to dev (one-time, before gitignore added).

## Tests
- New `tests/unit/runtime-detect.test.js`, 24 cases covering every runtime path (env-var-only, filesystem-only, combined) plus all `updateAndRestartCommand` outputs. Uses `vi.mock('node:fs')` so filesystem probes are deterministic on systemd test runners.
- `tests/translator/golden-url-header.test.js` snapshot regenerated.
- Confirmed `tests/unit/all-endpoints-robust.test.js` (14 failures returning 401 Invalid API key) also fails on `dev` before this release — pre-existing flaky tests with missing test API key setup, not a regression of this release.

## Install
```bash
npm install -g vansrouter
```

# v0.7.4 (2026-06-29)

Publish with a 2FA-bypass token (Classic Automation or Granular with bypass enabled). Earlier v0.7.3 publish attempt failed with EOTP because the token required an authenticator OTP; this release uses a bypass-2FA token issued from the package owner account (blugaaaaaaaa) so CI can publish without interactive 2FA.

## Changed
- Bump version to 0.7.4.
- No source changes since v0.7.3; this is a release-pipeline fix.

## Install
```bash
npm install -g vansrouter
```

# v0.7.3 (2026-06-29)

Publish npm package under the unscoped name `vansrouter`. The user owns `vansrouter` on npmjs.com via account `blugaaaaaaaa`; earlier attempts failed because the tokens in use were organization-scoped (`vanroute` org) instead of USER-scoped from the owner account.

## Changed
- Keep CLI npm package name as `vansrouter` (revert from scoped `@vanroute/vansrouter` experiment).
- Update version endpoint, updater config, sidebar messages, and CLI README install commands back to `vansrouter`.
- Bump version to `0.7.3` (v0.7.0/v0.7.1/v0.7.2 npm publish attempts failed with E404 due to org-scoped tokens).

## Install
```bash
npm install -g vansrouter
```

# v0.7.0 (2026-06-29)

First independent VansRouter release. Fork branding is now applied throughout the UI, CLI, documentation, and published artifacts while preserving the `~/.9router` data directory for backward compatibility.

## Infrastructure
- Unified release workflow (`.github/workflows/release.yml`) publishes both Docker images (GHCR + Docker Hub) and the `vansrouter` npm package on every `v*` tag push.
- Docker image: `ghcr.io/Vanszs/VansRouter:latest` and `vanszs/vansrouter:latest`.
- npm package: `vansrouter`.

## Branding
- Rename CLI npm package and UI labels from `9Router` to `VansRouter`.
- Update landing page, login page, CLI tray, terminal UI, and docs links to point to `github.com/Vanszs/VansRouter`.
- Update Docker / Compose docs to use VansRouter image while keeping host data path at `$HOME/.9router`.

## Notes
- Data directory remains `~/.9router` so existing users do not need to migrate.
- Internal provider/model IDs and autostart system identifiers are unchanged to avoid breaking existing configs.

# v0.5.12 (2026-06-26)

## Features
- Add token-saver dashboard page — decolua
- Add bulk delete for provider connections — teddytkz
- Resolve GitHub Copilot model catalog from upstream — caiqinzhou
- Add Venice AI provider — Brokenc0de
- Add Kiro external_idp import for Microsoft SSO (CLIProxyAPI) — Stevanus Pangau
- Overhaul Blackbox provider catalog + WebUI test support — suryacagur

## Fixes
- Provider thinking compatibility (DeepSeek/Gemini) — Mink Nguyen
- Stop double-counting streaming usage at source — decolua
- Usage logging dedupe to reduce stats churn — Mink Nguyen
- Prevent non-JSON SSE lines / duplicate [DONE] from breaking clients (PR #2046) — qianze
- Resolve Gemini TTS models from catalog — nguyenha935
- Support Kiro IDC (organization) token import — quanturbo
- Preserve forced streaming for JSON clients (#2031) — Joseph Yaksich
- Preserve Responses text format (Codex) — tenglong
- Support Gemini native TTS generateContent endpoint — nguyenha935
- Add missing zh-CN endpoint key label (i18n) — weimaozhen
- CodeBuddy: only send reasoning params when client requests reasoning (#2071) — Rex
- CodeBuddy CN: show one-shot bonus packs as expiring, not monthly-replenishing
- Show custom provider models in combo picker — Sapto
- Docker: add docker-compose.yml with headroom enabled by default — nitsuahlabs
- Clarify token diagnostics vs provider billing (headroom, #1998) — Sutarto Jordan Chrisfivo
- Translate openai-responses input through OpenAI for compression (#1998) — Ankit
- Kiro: report 1M context window for claude-opus-4.8 — EdisonPVE
- Avoid stale redirects after auth changes (#2100) — Emirhan
- Mark Claude Opus 4.7 (dashed id) as 1M context — Brokenc0de
- Preserve reasoning effort through Codex translations — ntdung6868
- Token-saver: full width card layout — decolua
- Antigravity: retry transient upstream failures — Sutarto Jordan Chrisfivo
- Param-support: handle strip rules without match/drop (#1960) — Joseph Yaksich
- Translator: resolve custom provider prefix in debug endpoint (#1083) — hamsa0x7

# v0.5.8 (2026-06-21)

## Features
- **Antigravity**: native image generation support (image models tagged kind:image, hiển thị trong media-providers UI)
- **CodeBuddy CN**: API key auth + credit quota tracker
- **CodeBuddy CN**: short model prefix alias "cbcn"

## Fixes
- **MiniMax-M3**: enable vision capability
- **Headroom**: support Docker sidecar proxy
- **Antigravity**: image executor fixes
- **mimo-free**: Chrome User-Agent rotation to bypass anti-abuse gate
- **cloudflare-ai**: flatten content-part arrays to string to avoid oneOf 400 (#1926)
- **Translator**: normalize tools to Anthropic-native shape for non-Anthropic providers
- **CLI**: handle Next.js 16 nested standalone output path (#1940)
- **Codex**: preserve custom tools during request normalization
- **next.config**: add new route for responses endpoint to API

# v0.5.6 (2026-06-20)

## Features
- **Ponytail**: minimalist code generation feature
- **Headroom**: proxy lifecycle management + dashboard UI (one-click start/stop, install detection, status probing, token saver, claude↔openai shape conversion)
- **CodeBuddy CN**: new OAuth provider (copilot.tencent.com) — 15-model catalog, /v2 inference, forced streaming, OpenAI-style reasoning
- **OpenCode-Go**: align models with official endpoints; route Qwen 3.7 MiniMax via /v1/messages, GLM/Kimi/DeepSeek/MiMo via /chat/completions

## Fixes
- **Anthropic-compatible validation**: use POST /v1/messages (GET /models not spec, false "invalid" for valid keys)
- **CLI tools**: tolerate JSONC configs in all 8 settings routes (opencode, openclaw, kilo, droid, cowork, copilot, claude, cline)
- **Gemini/Antigravity**: preserve 'pattern' in tool schema translation (glob/grep)
- **Combo/Fusion**: flatten Anthropic-style tool messages in panel calls (prevent 503)
- **Models**: store provider custom models by provider scope
- **Perplexity**: use /v1/models endpoint for key validation

# v0.5.4 (2026-06-18)

## Fixes
- **Kiro**: honor thinking effort budgets
- **AG/Kiro/Xiaomi**: provider fixes
- **Combo/Fusion**: flatten tool history in panel calls to prevent 503
- **LLM selector**: show custom vision models in selector and model list
- **Image**: prevent compatible nodes from shadowing provider aliases

# v00.5.2 (2026-06-17)

## Features
- **Combo Fusion strategy** — fans the prompt out to all member models in parallel, then a configurable judge model synthesizes one final answer (quorum-grace, anonymized sources, graceful degradation)
- **Per-combo strategy selector** — pick `fallback` / `round-robin` / `fusion` / `capacity` per combo (replaces the old round-robin toggle), with a judge picker for fusion
- **Capacity auto-switch** — reorders models per request so images/PDFs route to capable models first
- **Kiro headless API-key auth** (`ksk_`) + direct `claude↔kiro` route that avoids the lossy OpenAI two-hop pivot
- **Claude auto-ping** — warms the 5h quota window right after reset so a fresh window starts immediately (per-connection toggle)

## Fixes
- **Claude 429**: stop hammering the OAuth usage endpoint — cache resetAt, throttle quota refresh to 3 min, cool down after a 429 (chat unaffected)
- **Usage logs always empty**: missing `await` on `getAdapter()` in `getRecentLogs` made `/api/usage/logs` & `/api/usage/request-logs` return nothing
- **Executors**: strip params unsupported by the provider/model (drops deprecated `temperature` for claude-opus-4 → Anthropic 400)
- **Translator**: derive deterministic tool_call ids for gemini/antigravity → OpenAI so function call/response pair correctly (fixes tool-pairing 400s)
- **Antigravity**: strip `optional` from tool schemas before sending to Gemini
- **Claude-to-OpenAI**: handle OpenAI-format responses in the non-streaming path (e.g. xiaomi-tokenplan)
- **Usage views**: show edited connection names consistently across Providers & Quota Tracker
- **Security**: hardened reverse-proxy local-access trust
- **Security**: SSRF hardening on web fetch

## Internal
- Large **open-sse / translator refactor** (~40 commits): unified provider/model registry (LiteLLM-style `models[]` + `kind` field, 100 co-located registry files), single-sourced media/OAuth/refresh/token URLs, registry-based dispatch for usage & token-refresh, DRY translator concerns (buildUsage, encodeDataUri, finishReasonMap, chunkBuilder, reasoningDelta…), ESM-safe registry init, large-file splits, dead-code removal, and golden/no-regression test gates

# v0.4.80 (2026-06-13)

## Features
- Vercel AI Gateway: support embeddings, images and credit usage (#1183)
- Add MiMo Free no-auth provider (#1789)
- Vertex: support ADC `authorized_user` credential
- Cowork: re-enable Claude Cowork with preset-only stdio MCP
- Codex: bulk add accounts via JSON (#1719)
- Kiro: enable multi-endpoint failover for GenerateAssistantResponse (#1722)

## Fixes
- Security: re-auth on DB export/import + SSRF guard on web fetch
- Auth: real client IP rate-limiting + remote default-password guard
- Cerebras/Mistral: strip unsupported `client_metadata` from downstream requests (#1742)
- SiliconFlow: update baseUrl `.cn` -> `.com` + curate verified model list (#1760)
- Gemini-to-OpenAI: route unsigned thought parts to `reasoning_content` (#1752)
- Claude-to-OpenAI: strip Anthropic billing header from system prompt (#1765)
- Anthropic-compatible: send Bearer auth for third-party gateways (#1795)
- Usage-stats: avoid partial stats on initial SSE race (#1767)
- Proxy: use `export default` in proxy.js for Next.js 16 middleware detection
- Claude passthrough: add body normalization
- GitHub Copilot: refresh missing/expired token on models discovery (#1727) + add mappable gpt-5-mini/gpt-5.4-nano slots for Copilot MITM (#1653)
- Kiro: auto-resolve profileArn to prevent 403 on IDC login, enhance profile ARN resolution, update endpoint to `runtime.us-east-1.kiro.dev` (#1713)
- Tunnel: detect system-installed Tailscale via dual-socket probe (#1723) + non-blocking probes to prevent UI freeze
- CommandCode: force `stream=true` in transformRequest (#1706)
- Qoder: increase timeouts for reasoning models and improve stream handling
- Dashboard: show provider node name instead of connection name in topology (#1770) + show explicit `kind="llm"` combos on combos page (#1684)

## Docs
- README: add Indonesian 9Router tutorial video (#1709)

# v0.4.71 (2026-06-06)

## Features
- Add Qoder provider: device-flow OAuth, COSY signing, WAF-bypass body encoding, live model catalog, dashboard quota tracker, 11 models (#1372)
- Add new models: Claude Opus 4.8 (Claude Code), GPT 5.4 Mini (Codex)

## Fixes
- DeepSeek thinking mode: echo `reasoning_content` back on follow-up/tool-call turns so OpenCode-free and custom providers no longer 400 with "reasoning_content must be passed back" (#1543)
- Reasoning injector: match deepseek/kimi model ids case-insensitively (covers custom providers using capitalized model names)
- OpenCode suggested-models: include free models without the `-free` suffix, e.g. `big-pickle` (#1535)

## Improvements
- Codex: trim sunset models, keep gpt-5.5 / gpt-5.4 / gpt-5.3-codex family, add gpt-5.4-mini
- volcengine-ark: refresh model list (add DeepSeek-V4-Flash/Pro, drop EOL entries)
- Lower stream stall timeout 35s → 30s for faster hang detection

# v0.4.63 (2026-05-26)

## Fixes
- GitHub Copilot: never route Gemini/Claude models to the `/responses` endpoint; prevents misleading "does not support Responses API" 400s (#1062)
- proxyFetch: restore missing `Readable` import causing runtime `ReferenceError` in DNS-bypass fetch path

## Improvements
- Lower stream stall timeout from 60s → 35s for faster hang detection

# v0.4.62 (2026-05-26)

## Fixes
- Codex: auto-retry when upstream drops mid-stream (no more hangs)
- Codex: fix random 400/404 errors, tool-calling failures, and unstable prompt cache
- MITM: support Antigravity 2.x 
- Sanitize Read tool args to prevent retry loops from non-Anthropic models (#1144)
- Implement json_schema fallback for OpenAI-compatible providers without native Structured Output (#1343)
- Strip empty Read pages argument in OpenAI-to-Claude translator (#1354)
- Forward Gemini output dimensions for embeddings (#1366)
- Resolve setState-in-effect errors in dashboard components (#1362)
- Gemini CLI: reuse stored OAuth project IDs forAntigravity OAuth: metadata now matches the official client

## Improvements
- Gemini CLI: bump engine to 0.34.0
- Re-hide `qwen` (OAuth EOL) and `iflow` (not ready) providers

# v0.4.52 (2026-05-17)

## Features
- Add Vercel AI Gateway provider support (#1183)
- rtk: Kiro format tool result compression — handle conversationState.history & currentMessage, preserve error results, ~13.6% savings (#1194)

## Fixes
- openclaw: normalize agent.model object form `{primary, fallbacks}` before .startsWith → fix TypeError & 'not configured' status (#1216)
- Usage Details pagination: stay inside mobile viewport <640px (#1218)
- Fix test model error
- Fix MIMO provider in Codex
- Disable log file creation when using MITM AG

# v0.4.50 (2026-05-16)

## Fixes
- Fix duplicate tray icon on macOS when hiding to tray
- Fix tray not showing in background mode on macOS
- Fix hide to tray broken on Windows/Linux
- Fix Shutdown button in web UI not working

# v0.4.49 (2026-05-16)

## Features
- Add Kiro provider support: full request/response translation, live model listing, reasoning content support
- Add `buildOutput` RTK filter with autodetect for npm/yarn/cargo build logs
- Add MITM warning notification in tray and dashboard

## Improvements
- Add modalities (input/output) to model configuration for OpenCode
- Fix tray hide-to-tray: keep current process alive instead of spawning detached child (fixes macOS NSStatusItem ghost icon)
- Fix tray kill: graceful shutdown with SIGTERM/SIGKILL escalation
- Fix SIGHUP handling so macOS terminal close doesn't kill tray process
- Hide deprecated providers (qwen, iflow, antigravity)
- Update i18n across 32 languages

## Fixes
- Fix model check (test-models) blocked by dashboardGuard: pass machineId-based CLI token in internal self-calls

# v0.4.46 (2026-06-15)

## Breaking Changes
- Tunnel public URL changed — old tunnel links no longer work, please reconnect to get the new URL

# v0.4.44 (2026-06-15)

## Features
- Add Blackbox provider with `bb` alias (#1143)
- Add Xiaomi token plan provider
- Enhance model select modal UX + modal traffic lights (#1111)
- Default Usage dashboard period to Today (#1141)

## Fixes
- Fix Cowork model selection and Windows CLI packaging (#1129)
- Update provider name retrieval for compatibility provider (#1135)
- Update JWT_SECRET handling

# v0.4.41 (2026-06-14)

## Features
- Add jcode CLI tool integration with auto-configuration (#1047)
- Redesign CLI Tools dashboard: grid layout (1/2/3 cols) + dedicated detail page per tool
- Add drag-and-drop reordering for combo models (#1108)
- Add Today period option to Usage & Analytics (#1063)
- Add DeepSeek V4 Pro effort aliases (#950)

## Fixes
- fix(autostart): work on nvm + npm 9/10, actually register with launchctl (#1104, fixes #1082)
- Fix Ollama usage not tracked/shown in UI (#1102)
- fix(opencode): preserve DeepSeek reasoning content (#1099, fixes #1093)
- Fix TUI input lag (replace enquirer with native readline, persistent raw mode)
- fix(ui): show API key row actions on mobile (#1112)

## Improvements
- Dashboard: reorganize menu actions across sidebar/header/profile
- Translator: add data-driven coverage, bug-exposing cases, and real provider smoke tests

# v0.4.39 (2026-06-14)

## Fixes
- fix(docker): restore `/app/server.js` (v0.4.38 regression)
