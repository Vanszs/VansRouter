"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { Modal, Button, Input } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { DEVICE_CODE_OAUTH_PROVIDERS } from "@/shared/constants/oauthProviders";
import { CHATGPT_FIXED_PORT } from "open-sse/config/chatgpt.js";

const FIXED_PORT_PROXIES = {
  codex: { port: 1455, path: "/auth/callback", host: "localhost" },
  chatgpt: { port: CHATGPT_FIXED_PORT, path: "/auth/callback", host: "localhost" },
  xai: { port: 56121, path: "/callback", host: "127.0.0.1" },
};

function stopFixedPortProxy(provider) {
  if (FIXED_PORT_PROXIES[provider]) {
    fetch(`/api/oauth/${provider}/stop-proxy`).catch(() => {});
  }
}

/**
 * OAuth Modal Component
 * - Localhost: Auto callback via popup message
 * - Remote: Manual paste callback URL
 */
export default function OAuthModal({ isOpen, provider, providerInfo, onSuccess, onClose, oauthMeta, idcConfig }) {
  const [step, setStep] = useState("waiting"); // waiting | input | success | error
  const [authData, setAuthData] = useState(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [error, setError] = useState(null);
  const [isDeviceCode, setIsDeviceCode] = useState(false);
  const [deviceData, setDeviceData] = useState(null);
  const [polling, setPolling] = useState(false);
  const popupRef = useRef(null);
  const pollingAbortRef = useRef(false);
  const openedRef = useRef(false);
  const { copied, copy } = useCopyToClipboard();

  // Client-only values hydrated after mount to avoid SSR mismatches
  const [isLocalhost, setIsLocalhost] = useState(false);
  const [placeholderUrl, setPlaceholderUrl] = useState("/callback?code=...");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time client window.location hydration after mount.
    setIsLocalhost(window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
    setPlaceholderUrl(`${window.location.origin}/callback?code=...`);
  }, []);
  const callbackProcessedRef = useRef(false);
  const callbackProcessingRef = useRef(false);
  const flowIdRef = useRef(0);
  const sleepTimerRef = useRef(null);
  const sleepResolveRef = useRef(null);
  const onSuccessRef = useRef(onSuccess);
  useEffect(() => {
    onSuccessRef.current = onSuccess;
  });

  const cancelSleep = useCallback(() => {
    if (sleepTimerRef.current) {
      clearTimeout(sleepTimerRef.current);
      sleepTimerRef.current = null;
    }
    if (sleepResolveRef.current) {
      const resolve = sleepResolveRef.current;
      sleepResolveRef.current = null;
      resolve();
    }
  }, []);

  useEffect(() => () => {
    flowIdRef.current += 1;
    pollingAbortRef.current = true;
    openedRef.current = false;
    cancelSleep();
  }, [cancelSleep]);

  // Define all useCallback hooks BEFORE the useEffects that reference them

  // Exchange tokens
  const exchangeTokens = useCallback(async (code, state) => {
    if (!authData) return;
    const flowId = flowIdRef.current;
    try {
      if (provider === "antigravity" && (!state || state !== authData.state)) {
        throw new Error("This callback does not match the current Antigravity sign-in. Start sign-in again.");
      }
      const res = await fetch(`/api/oauth/${provider}/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          redirectUri: authData.redirectUri,
          codeVerifier: authData.codeVerifier,
          state,
          ...(oauthMeta ? { meta: oauthMeta } : {}),
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (flowId !== flowIdRef.current) return;

      setStep("success");
      onSuccessRef.current?.();
      return true;
    } catch (err) {
      if (flowId !== flowIdRef.current) return false;
      setError(err.message);
      setStep("error");
      return false;
    }
  }, [authData, provider, oauthMeta]);

  const completeXaiManualCode = useCallback(async (code) => {
    if (!authData?.state) return;
    const flowId = flowIdRef.current;
    try {
      const res = await fetch("/api/oauth/xai/manual-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, state: authData.state }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (flowId !== flowIdRef.current || !openedRef.current) return;

      setStep("success");
      onSuccessRef.current?.();
    } catch (err) {
      if (flowId !== flowIdRef.current || !openedRef.current) return;
      setError(err.message);
      setStep("error");
    }
  }, [authData]);

  // Poll for device code token
  const startPolling = useCallback(async (deviceCode, codeVerifier, interval, extraData, deadlineMs) => {
    const flowId = flowIdRef.current;
    pollingAbortRef.current = false;
    setPolling(true);
    // Honor the upstream's expires_in when supplied (qoder sets 300s) so we
    // don't time out earlier than the device code itself. Default 120s
    // matches the prior behavior for providers that don't surface a value.
    const startedAt = Date.now();
    const deadline = startedAt + (Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : 120_000);

    while (Date.now() < deadline) {
      // Check if polling should be aborted
      if (pollingAbortRef.current || flowId !== flowIdRef.current || !openedRef.current) {
        console.log("[OAuthModal] Polling aborted");
        setPolling(false);
        return;
      }

      // Delay between polls; re-check abort after waking
      cancelSleep();
      await new Promise((resolve) => {
        sleepResolveRef.current = resolve;
        sleepTimerRef.current = setTimeout(() => {
          sleepTimerRef.current = null;
          sleepResolveRef.current = null;
          resolve();
        }, interval * 1000);
      });

      if (pollingAbortRef.current || flowId !== flowIdRef.current || !openedRef.current) {
        console.log("[OAuthModal] Polling aborted after sleep");
        setPolling(false);
        return;
      }

      try {
        const res = await fetch(`/api/oauth/${provider}/poll`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deviceCode, codeVerifier, extraData }),
        });

        const data = await res.json();
        if (flowId !== flowIdRef.current || !openedRef.current) return;

        if (data.success) {
          pollingAbortRef.current = true; // Stop polling immediately
          setStep("success");
          setPolling(false);
          onSuccessRef.current?.();
          return;
        }

        if (data.error === "expired_token" || data.error === "access_denied" || data.fatal) {
          throw new Error(data.errorDescription || data.error);
        }

        if (data.error === "slow_down") {
          interval = Math.min(interval + 5, 30);
        }
      } catch (err) {
        if (flowId !== flowIdRef.current || !openedRef.current) return;
        setError(err.message);
        setStep("error");
        setPolling(false);
        return;
      }
    }

    if (flowId !== flowIdRef.current || !openedRef.current) return;
    setError("Authorization timeout");
    setStep("error");
    setPolling(false);
  }, [provider, cancelSleep]);

  // Start OAuth flow
  const startOAuthFlow = useCallback(async () => {
    if (!provider) return;
    const flowId = ++flowIdRef.current;
    callbackProcessedRef.current = false;
    pollingAbortRef.current = false;
    try {
      setError(null);

      // Device code flow providers (must match oauth providers with flowType: "device_code")
      const deviceCodeProviders = DEVICE_CODE_OAUTH_PROVIDERS;
      if (deviceCodeProviders.includes(provider)) {
        setIsDeviceCode(true);
        setStep("waiting");

        const deviceCodeUrl = new URL(`/api/oauth/${provider}/device-code`, window.location.origin);
        if (provider === "kiro" && idcConfig?.startUrl) {
          deviceCodeUrl.searchParams.set("start_url", idcConfig.startUrl);
          if (idcConfig.region) {
            deviceCodeUrl.searchParams.set("region", idcConfig.region);
          }
          deviceCodeUrl.searchParams.set("auth_method", "idc");
        }
        const res = await fetch(deviceCodeUrl.toString());
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        if (flowId !== flowIdRef.current || !openedRef.current) return;

        setDeviceData(data);

        // Auto-open verification URL in new tab
        const verifyUrl = data.verification_uri_complete || data.verification_uri;
        if (verifyUrl) window.open(verifyUrl, "_blank", "noopener,noreferrer");

        // Pass extraData for Kiro (contains _clientId, _clientSecret) and
        // Qoder (contains _qoderMachineId / _qoderNonce — needed so mapTokens
        // can persist the machine id alongside the token).
        const DEVICE_CODE_EXTRA_KEYS = {
          kiro: ["_clientId", "_clientSecret", "_region", "_authMethod", "_startUrl"],
          qoder: ["_qoderNonce", "_qoderMachineId"],
          kimi: ["_kimiDeviceId"],
          "kimi-coding": ["_kimiDeviceId"],
          glm: ["_zcodePollToken"],
          "minimax-code": ["_minimaxPollByUser"],
          "minimax-code-global": ["_minimaxPollByUser"],
          "opendesign-go": ["_deviceSecret"],
        };
        const extraKeys = DEVICE_CODE_EXTRA_KEYS[provider];
        const extraData = extraKeys
          ? {
              ...Object.fromEntries(extraKeys.map((k) => [k, data[k]])),
              ...(provider === "qoder" ? { _qoderVerifier: data.codeVerifier } : {}),
            }
          : null;
        startPolling(
          // MiniMax's device-code variant returns no device_code: the token
          // endpoint is polled with the user_code itself.
          data.device_code || data.user_code,
          data.codeVerifier,
          data.interval || 5,
          extraData,
          // Use the upstream's expires_in if present so we don't time out
          // before the device code itself (qoder gives 300s).
          Number.isFinite(data.expires_in) && data.expires_in > 0
            ? data.expires_in * 1000
            : undefined,
        );
        return;
      }

      // Authorization code flow - build redirect URI (some providers require fixed ports)
      const appPort = window.location.port || (window.location.protocol === "https:" ? "443" : "80");
      const proxyConfig = FIXED_PORT_PROXIES[provider] || null;
      let redirectUri;
      if (proxyConfig) {
        redirectUri = `http://${proxyConfig.host}:${proxyConfig.port}${proxyConfig.path}`;
      } else if (provider === "zcode") {
        // Z.ai client (per ZCode source) only accepts custom URL scheme `zcode://zai-auth/callback`.
        // Browser shows ERR_UNKNOWN_URL_SCHEME; user copies URL from address bar → manual paste.
        redirectUri = "zcode://zai-auth/callback";
      } else {
        redirectUri = `http://localhost:${appPort}/callback`;
      }

      // Build authorize URL first to get codeVerifier/state for server-side proxy mode
      const authorizeUrl = new URL(`/api/oauth/${provider}/authorize`, window.location.origin);
      authorizeUrl.searchParams.set("redirect_uri", redirectUri);
      if (oauthMeta) {
        Object.entries(oauthMeta).forEach(([k, v]) => { if (v) authorizeUrl.searchParams.set(k, v); });
      }
      const res = await fetch(authorizeUrl.toString());
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (flowId !== flowIdRef.current || !openedRef.current) return;

      // Shared fixed-port callback proxy branch (codex, chatgpt, xai)
      let proxyActive = false;
      let proxyServerSide = false;
      let portBusyError = null;
      if (proxyConfig) {
        try {
          const proxyUrl = new URL(`/api/oauth/${provider}/start-proxy`, window.location.origin);
          proxyUrl.searchParams.set("app_port", appPort);
          proxyUrl.searchParams.set("state", data.state);
          proxyUrl.searchParams.set("code_verifier", data.codeVerifier);
          proxyUrl.searchParams.set("redirect_uri", redirectUri);
          if (data.nonce) proxyUrl.searchParams.set("nonce", data.nonce);
          const proxyRes = await fetch(proxyUrl.toString());
          const proxyData = await proxyRes.json();
          if (flowId !== flowIdRef.current || !openedRef.current) return;
          proxyActive = !!proxyData.success;
          proxyServerSide = !!proxyData.serverSide;
          if (!proxyActive && proxyData.reason === "port_busy") {
            portBusyError = new Error(`Port ${proxyConfig.port} in use; close the conflicting process and retry`);
          }
        } catch {
          proxyActive = false;
        }
      }
      if (portBusyError) throw portBusyError;

      setAuthData({ ...data, redirectUri, proxyProvider: proxyServerSide ? provider : null });

      // Guard: device_code providers return authUrl:null from /authorize. Never window.open(null)
      // (browsers coerce it to the relative path ".../null").
      if (!data.authUrl) {
        if (data.flowType === "device_code") {
          throw new Error(
            `Provider ${provider} uses device-code login but is not wired in the OAuth modal device-code list`
          );
        }
        throw new Error("No authorization URL returned from OAuth provider");
      }

      if (proxyConfig && proxyActive) {
        // Proxy active: callback will be handled server-side (auto-exchange) or via channels (fallback)
        setStep("waiting");
        popupRef.current = window.open(data.authUrl, "oauth_popup", "width=600,height=700");
        if (!popupRef.current) {
          setStep("input");
        }
      } else if (!isLocalhost || proxyConfig || provider === "zcode") {
        // Non-localhost or proxy failed or zcode (custom-scheme callback): manual input mode
        setStep("input");
        window.open(data.authUrl, "_blank");
      } else {
        // Localhost (non-fixed-port): Open popup and wait for message
        setStep("waiting");
        popupRef.current = window.open(data.authUrl, "oauth_popup", "width=600,height=700");
        if (!popupRef.current) {
          setStep("input");
        }
      }
    } catch (err) {
      if (flowId !== flowIdRef.current || !openedRef.current) return;
      setError(err.message);
      setStep("error");
    }
  }, [provider, isLocalhost, startPolling, oauthMeta, idcConfig]);

  const resetOAuthState = useCallback(() => {
    flowIdRef.current += 1;
    callbackProcessedRef.current = false;
    setAuthData(null);
    setCallbackUrl("");
    setError(null);
    setIsDeviceCode(false);
    setDeviceData(null);
    setPolling(false);
  }, []);

  // Reset state and start OAuth when modal opens
  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = isOpen && !prevOpenRef.current;
    const justClosed = !isOpen && prevOpenRef.current;
    prevOpenRef.current = isOpen;

    if (justOpened && provider) {
      if (openedRef.current) return;
      openedRef.current = true;
      resetOAuthState();
      pollingAbortRef.current = false;
      startOAuthFlow();
    } else if (justClosed) {
      flowIdRef.current += 1;
      pollingAbortRef.current = true;
      cancelSleep();
      openedRef.current = false;
      stopFixedPortProxy(provider);
    }
  }, [isOpen, provider, startOAuthFlow, resetOAuthState, cancelSleep]);

  // Fixed-port server-side mode: poll status (proxy auto-exchanges + saves DB)
  useEffect(() => {
    const pollProvider = authData?.proxyProvider || null;
    if (!pollProvider || !authData?.state) return;
    if (callbackProcessedRef.current) return;
    let cancelled = false;
    let timerId = null;
    const POLL_INTERVAL_MS = 1500;
    const MAX_ATTEMPTS = 200; // ~5 minutes
    let attempts = 0;

    const tick = async () => {
      timerId = null;
      if (cancelled || callbackProcessedRef.current) return;
      attempts += 1;
      try {
        const res = await fetch(`/api/oauth/${pollProvider}/poll-status?state=${encodeURIComponent(authData.state)}`);
        const data = await res.json();
        if (cancelled || callbackProcessedRef.current) return;
        if (data.status === "done") {
          callbackProcessedRef.current = true;
          setStep("success");
          onSuccessRef.current?.();
          return;
        }
        if (data.status === "error") {
          callbackProcessedRef.current = true;
          setError(data.error || "Authentication failed");
          setStep("error");
          return;
        }
      } catch {
        // Network error, keep polling
      }
      if (cancelled || callbackProcessedRef.current) return;
      if (attempts >= MAX_ATTEMPTS) {
        callbackProcessedRef.current = true;
        setError("Authentication timeout");
        setStep("error");
        return;
      }
      timerId = setTimeout(tick, POLL_INTERVAL_MS);
    };
    timerId = setTimeout(tick, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
    };
  }, [authData]);

  // Listen for OAuth callback via multiple methods
  useEffect(() => {
    if (!authData) return;
    callbackProcessedRef.current = false; // Reset when authData changes
    callbackProcessingRef.current = false;

    // Handler for callback data - only process once
    const handleCallback = async (data) => {
      if (callbackProcessedRef.current || callbackProcessingRef.current) return;

      const { code, state, error: callbackError, errorDescription } = data;
      // A different sign-in can publish on the same browser channel.
      if (provider === "antigravity" && (!state || state !== authData.state)) return;
      if (state !== authData.state) return;

      if (callbackError) {
        callbackProcessedRef.current = true;
        setError(errorDescription || callbackError);
        setStep("error");
        return;
      }

      if (code) {
        callbackProcessingRef.current = true;
        const succeeded = await exchangeTokens(code, state);
        callbackProcessingRef.current = false;
        if (succeeded) callbackProcessedRef.current = true;
      }
    };

    // Method 1: postMessage from popup
    const handleMessage = (event) => {
      // Validate origin strictly: must be same origin or loopback/localhost
      let isLoopback = false;
      try {
        const originUrl = new URL(event.origin);
        isLoopback = originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1";
      } catch {}
      const isSameOrigin = event.origin === window.location.origin;
      if (!isLoopback && !isSameOrigin) return;
      
      if (event.data?.type === "oauth_callback") {
        handleCallback(event.data.data);
      }
    };
    window.addEventListener("message", handleMessage);

    // Method 2: BroadcastChannel
    let channel;
    try {
      channel = new BroadcastChannel("oauth_callback");
      channel.onmessage = (event) => handleCallback(event.data);
    } catch (e) {
      console.log("BroadcastChannel not supported");
    }

    // Method 3: localStorage event
    const handleStorage = (event) => {
      if (event.key === "oauth_callback_v1" && event.newValue) {
        try {
          const data = JSON.parse(event.newValue);
          if (data.state === authData.state) {
            handleCallback(data);
            localStorage.removeItem("oauth_callback_v1");
          }
        } catch (e) {
          console.log("Failed to parse localStorage data");
        }
      }
    };
    window.addEventListener("storage", handleStorage);

    // Also check localStorage on mount (in case callback already happened)
    try {
      const stored = localStorage.getItem("oauth_callback_v1");
      if (stored) {
        const data = JSON.parse(stored);
        if (data.state === authData.state) {
          if (data.timestamp && Date.now() - data.timestamp < 30000) {
            handleCallback(data);
          }
          localStorage.removeItem("oauth_callback_v1");
        }
      }
    } catch {
      // localStorage may be unavailable or data may be malformed - ignore silently
    }

    return () => {
      window.removeEventListener("message", handleMessage);
      window.removeEventListener("storage", handleStorage);
      if (channel) channel.close();
    };
  }, [authData, exchangeTokens, provider]);

  // Handle manual URL input
  const handleManualSubmit = async () => {
    try {
      setError(null);

      const input = callbackUrl.trim();

      // Detect raw JWT access token (starts with eyJ) — skip URL parsing
      if (input.startsWith("eyJ") && input.includes(".")) {
        await exchangeTokens(input, null);
        return;
      }

      if (provider === "xai" && input && !input.includes("://") && !input.includes("?") && !input.includes("code=")) {
        await completeXaiManualCode(input);
        return;
      }

      // Zcode: accept bare code (no scheme/query) — use state from pending auth
      if (provider === "zcode" && input && !input.includes("://") && !input.includes("?")) {
        await exchangeTokens(input, authData?.state);
        return;
      }

      // URL parsing works for both http(s):// and custom schemes like zcode://
      const url = new URL(input);
      const code = url.searchParams.get("code") || url.searchParams.get("authCode");
      const state = url.searchParams.get("state");
      const errorParam = url.searchParams.get("error");

      if (errorParam) {
        throw new Error(url.searchParams.get("error_description") || errorParam);
      }

      if (!code) {
        throw new Error(
          provider === "xai"
            ? "Paste the callback URL or copied xAI code"
            : provider === "zcode"
              ? "No authorization code found. Paste the full zcode:// URL from your browser's address bar (e.g. zcode://zai-auth/callback?code=...&state=...) or just the code value."
              : "No authorization code found in URL"
        );
      }

      await exchangeTokens(code, state);
    } catch (err) {
      setError(err.message);
      setStep("error");
    }
  };

  // Clear session on modal close + cleanup proxy
  const handleClose = useCallback(() => {
    cancelSleep();
    stopFixedPortProxy(provider);
    onClose();
  }, [onClose, provider, cancelSleep]);

  if (!provider || !providerInfo) return null;
  const isXaiProvider = provider === "xai";
  const deviceLoginUrl = deviceData?.verification_uri_complete || deviceData?.verification_uri || "";
  const modalTitle = isXaiProvider ? "Connect Grok Build OAuth" : `Connect ${providerInfo.name}`;
  const manualPlaceholder = isXaiProvider
    ? "http://127.0.0.1:56121/callback?code=... or copied code"
    : placeholderUrl;

  return (
    <Modal isOpen={isOpen} title={modalTitle} onClose={handleClose} size="lg">
      <div className="flex flex-col gap-4">
        {/* Waiting + Manual Input combined (non-device-code) */}
        {(step === "waiting" || step === "input") && !isDeviceCode && (
          <>
            {/* Option A: Auto via popup (only while waiting) */}
            {step === "waiting" && (
              <>
                <div className="flex items-center gap-2 px-3 py-2 border border-border rounded-lg bg-sidebar/50">
                  <span className="material-symbols-outlined text-base text-primary animate-spin">
                    progress_activity
                  </span>
                  <span className="text-sm">
                    {isXaiProvider ? "Waiting for Grok Build OAuth…" : "Waiting for popup authorization…"}
                  </span>
                </div>

                {/* Divider */}
                <div className="flex items-center gap-3 my-1">
                  <div className="flex-1 h-px bg-border" />
                  <span className="text-xs text-text-muted uppercase tracking-wider">Or paste callback URL manually</span>
                  <div className="flex-1 h-px bg-border" />
                </div>
              </>
            )}

            {/* Option B: Manual paste */}
            <div className="space-y-4">
              <div>
                <p className="text-sm font-medium mb-2">
                  Step 1: Open this {isXaiProvider ? "Grok Build OAuth URL" : "URL"} in your browser
                </p>
                <div className="flex gap-2">
                  <Input value={authData?.authUrl || ""} readOnly className="flex-1 font-mono text-xs" />
                  <Button variant="secondary" icon={copied === "auth_url" ? "check" : "content_copy"} onClick={() => copy(authData?.authUrl, "auth_url")} disabled={!authData?.authUrl}>
                    Copy
                  </Button>
                </div>
              </div>

              <div>
                <p className="text-sm font-medium mb-2">
                  Step 2: Paste the {provider === "xai" ? "callback URL or copied code" : "callback URL"} here
                </p>
                <p className="text-xs text-text-muted mb-2">
                  {provider === "xai"
                    ? "If xAI shows a code instead of redirecting, paste that code here."
                    : "After authorization, copy the full URL from your browser."}
                </p>
                <Input
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                  placeholder={manualPlaceholder}
                  className="font-mono text-xs"
                />
              </div>
            </div>

            <div className="flex gap-2">
              <Button onClick={handleManualSubmit} fullWidth disabled={!callbackUrl}>
                Connect
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        )}

        {/* Device Code Flow - Waiting */}
        {step === "waiting" && isDeviceCode && deviceData && (
          <>
            <div className="text-center py-4">
              <p className="text-sm text-text-muted mb-4">
                Visit the login URL below and authorize:
              </p>
              <div className="bg-sidebar p-4 rounded-lg mb-4">
                <p className="text-xs text-text-muted mb-1">Login URL</p>
                <div className="flex items-center gap-2">
                  <code className="flex-1 text-sm break-all">{deviceLoginUrl}</code>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={copied === "login_url" ? "check" : "content_copy"}
                    onClick={() => copy(deviceLoginUrl, "login_url")}
                    disabled={!deviceLoginUrl}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="open_in_new"
                    onClick={() => window.open(deviceLoginUrl, "_blank", "noopener,noreferrer")}
                    disabled={!deviceLoginUrl}
                  >
                    Open
                  </Button>
                </div>
              </div>
              {deviceData.user_code && (
                <div className="bg-primary/10 p-4 rounded-lg">
                  <p className="text-xs text-text-muted mb-1">Your Code</p>
                  <div className="flex items-center justify-center gap-2">
                    <p className="text-2xl font-mono font-bold text-primary">{deviceData.user_code}</p>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={copied === "user_code" ? "check" : "content_copy"}
                      onClick={() => copy(deviceData.user_code, "user_code")}
                    />
                  </div>
                </div>
              )}
            </div>
            {polling && (
              <div className="flex items-center justify-center gap-2 text-sm text-text-muted">
                <span className="material-symbols-outlined animate-spin">progress_activity</span>
                Waiting for authorization...
              </div>
            )}
          </>
        )}

        {/* Success Step */}
        {step === "success" && (
          <div className="text-center py-6">
            <div className="size-16 mx-auto mb-4 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-green-600">check_circle</span>
            </div>
            <h3 className="text-lg font-semibold mb-2">Connected Successfully!</h3>
            <p className="text-sm text-text-muted mb-4">
              Your {providerInfo.name} account has been connected.
            </p>
            <Button onClick={handleClose} fullWidth>
              Done
            </Button>
          </div>
        )}

        {/* Error Step */}
        {step === "error" && (
          <div className="text-center py-6">
            <div className="size-16 mx-auto mb-4 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-red-600">error</span>
            </div>
            <h3 className="text-lg font-semibold mb-2">Connection Failed</h3>
            <p className="text-sm text-red-600 mb-4">{error}</p>
            <div className="flex gap-2">
              <Button onClick={startOAuthFlow} variant="secondary" fullWidth>
                Try Again
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

