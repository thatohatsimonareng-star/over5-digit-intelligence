import { DurableObject } from "cloudflare:workers";

const ALLOWED_DASHBOARD_ORIGINS = new Set([
  "https://thatohatsimonareng-star.github.io",
  "https://over5-digit-intelligence.thathatsi-monareng.workers.dev",
  "https://over5-digit-api.thatohatsi-monareng.workers.dev"
]);
const SESSION_COOKIE = "ov5_session";
const API_BASE = "https://api.derivws.com";

function isAllowedDashboardOrigin(origin) {
  return Boolean(origin && ALLOWED_DASHBOARD_ORIGINS.has(origin));
}
function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store"
  };
}
function cookieValue(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([A-Za-z0-9_-]+)"));
  return match ? match[1] : null;
}
function newSessionId() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function sessionCookie(value, maxAge) {
  return SESSION_COOKIE + "=" + value + "; Path=/; Max-Age=" + maxAge + "; Secure; HttpOnly; SameSite=Lax";
}
async function callSession(env, sessionId, path, method, body) {
  const id = env.TRADING_SESSION.idFromName(sessionId);
  const init = { method: method || "GET", headers: { "Content-Type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return env.TRADING_SESSION.get(id).fetch(new Request("https://session.internal" + path, init));
}
function jsonError(message, status) {
  return Response.json({ ok: false, error: message }, {
    status: status || 400,
    headers: { "Cache-Control": "no-store" }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders();
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      if (origin && !isAllowedDashboardOrigin(origin) && origin !== url.origin) {
        return new Response("Origin not allowed", { status: 403 });
      }
      return new Response(null, { status: 204, headers: cors });
    }

    // Start Deriv OAuth 2.0 + PKCE. The session cookie is HttpOnly; tokens never enter page JavaScript.
    if (request.method === "GET" && url.pathname === "/auth/start") {
      if (origin && origin !== url.origin) return jsonError("Open the dashboard directly before connecting.", 403);
      if (!env.DERIV_CLIENT_ID) return jsonError("Deriv OAuth is not configured yet. Add DERIV_CLIENT_ID in Cloudflare Worker variables and DERIV_CLIENT_SECRET as a secret, then try again.", 503);
      const sid = cookieValue(request, SESSION_COOKIE) || newSessionId();
      const redirectUri = env.DERIV_REDIRECT_URI || (url.origin + "/");
      if (new URL(redirectUri).origin !== url.origin) {
        return jsonError("DERIV_REDIRECT_URI must use this dashboard's exact origin.", 500);
      }
      const response = await callSession(env, sid, "/auth/start", "POST", {
        redirectUri: redirectUri,
        clientId: env.DERIV_CLIENT_ID
      });
      const result = await response.json();
      if (!response.ok || !result.authorizationUrl) return jsonError(result.error || "Could not start Deriv authorization.", response.status || 500);
      return new Response(null, {
        status: 302,
        headers: {
          "Location": result.authorizationUrl,
          "Set-Cookie": sessionCookie(sid, 2592000),
          "Cache-Control": "no-store"
        }
      });
    }

    // Deriv returns the authorization code to the exact registered root redirect URI.
    if (request.method === "GET" && url.pathname === "/" &&
        (url.searchParams.has("code") || url.searchParams.has("error"))) {
      const sid = cookieValue(request, SESSION_COOKIE);
      if (!sid) return new Response("Login session missing. Return to the dashboard and connect again.", { status: 400 });
      const resultResponse = await callSession(env, sid, "/auth/callback", "POST", {
        code: url.searchParams.get("code"),
        state: url.searchParams.get("state"),
        error: url.searchParams.get("error"),
        errorDescription: url.searchParams.get("error_description"),
        redirectUri: env.DERIV_REDIRECT_URI || (url.origin + "/")
      });
      const result = await resultResponse.json();
      const destination = new URL("/", url.origin);
      destination.searchParams.set("auth", resultResponse.ok && result.ok ? "connected" : "failed");
      return new Response(null, {
        status: 303,
        headers: {
          "Location": destination.toString(),
          "Cache-Control": "no-store"
        }
      });
    }

    // Same-origin account API. Mutating requests are protected by the session cookie and Origin check.
    if (url.pathname === "/api/status" ||
        url.pathname === "/api/select-account" ||
        url.pathname === "/api/refresh-accounts" ||
        url.pathname === "/api/otp" ||
        url.pathname === "/api/disconnect") {
      if (origin && origin !== url.origin) return jsonError("Cross-origin request rejected.", 403);
      const sid = cookieValue(request, SESSION_COOKIE);
      if (!sid) return jsonError("No connected browser session. Connect your Deriv account first.", 401);
      const body = request.method === "GET" ? undefined : await request.text();
      const response = await callSession(env, sid, url.pathname, request.method, body ? JSON.parse(body) : undefined);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      if (url.pathname === "/api/disconnect" && response.ok) {
        headers.append("Set-Cookie", sessionCookie("", 0));
      }
      return new Response(response.body, { status: response.status, headers: headers });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "over5-digit-api",
        stage: "deriv-oauth-account-connection",
        durableObjects: "configured",
        dashboardServedByWorker: true,
        oauthConfigured: Boolean(env.DERIV_CLIENT_ID),
        accountConnected: false,
        tradingEnabled: false,
        timestamp: new Date().toISOString()
      }, { headers: cors });
    }

    if (request.method === "GET" && url.pathname === "/diagnostics") {
      return Response.json({
        service: "over5-digit-api",
        requestOrigin: origin,
        dashboardOriginAccepted: isAllowedDashboardOrigin(origin),
        durableObjectBindingConfigured: Boolean(env.TRADING_SESSION),
        staticAssetsBindingConfigured: Boolean(env.ASSETS),
        dashboardServedByWorker: true,
        oauthConfigured: Boolean(env.DERIV_CLIENT_ID),
        websocketRoute: "/session",
        tradingEnabled: false
      }, { headers: cors });
    }

    if (request.method === "GET" && url.pathname === "/do-probe") {
      const id = env.TRADING_SESSION.idFromName("main");
      try {
        const probeUrl = new URL(request.url);
        probeUrl.pathname = "/do-probe";
        const response = await env.TRADING_SESSION.get(id).fetch(
          new Request(probeUrl.toString(), { method: "GET" })
        );
        const body = await response.text();
        return new Response(body, {
          status: response.status,
          headers: {
            ...cors,
            "Content-Type": response.headers.get("Content-Type") || "application/json"
          }
        });
      } catch (error) {
        console.error("Durable Object HTTP probe failed", error);
        return Response.json({
          ok: false,
          stage: "durable-object-fetch",
          error: String(error?.message || error),
          tradingEnabled: false
        }, { status: 500, headers: cors });
      }
    }

    if (url.pathname === "/session") {
      if (!isAllowedDashboardOrigin(origin)) {
        console.warn("Rejected WebSocket origin", origin || "(missing)");
        return new Response("Origin not allowed", { status: 403 });
      }
      if (request.method !== "GET" ||
          request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required", { status: 426 });
      }
      const id = env.TRADING_SESSION.idFromName("main");
      try {
        return await env.TRADING_SESSION.get(id).fetch(request);
      } catch (error) {
        console.error("Durable Object WebSocket proxy failed", error);
        return new Response("Durable Object WebSocket route failed", {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    if (request.method === "GET" && env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
};

export class TradingSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/do-probe") {
      return Response.json({
        ok: true,
        durableObject: "TradingSession",
        instanceReachable: true,
        tradingEnabled: false,
        timestamp: new Date().toISOString()
      });
    }

    if (request.method === "POST" && url.pathname === "/auth/start") {
      if (!this.env.DERIV_CLIENT_ID) return jsonError("DERIV_CLIENT_ID is not configured.", 503);
      const body = await request.json();
      const redirectUri = String(body.redirectUri || "");
      if (!redirectUri.startsWith("https://")) return jsonError("HTTPS redirect URI required.", 400);
      const verifierBytes = crypto.getRandomValues(new Uint8Array(64));
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
      let verifier = "";
      for (const value of verifierBytes) verifier += alphabet[value % alphabet.length];
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(hash)))
        .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const stateBytes = crypto.getRandomValues(new Uint8Array(24));
      const state = Array.from(stateBytes, (b) => b.toString(16).padStart(2, "0")).join("");
      await this.ctx.storage.delete("oauth_error");
      await this.ctx.storage.delete("deriv_access_token");
      await this.ctx.storage.delete("deriv_token_expiry");
      await this.ctx.storage.put("oauth_pending", {
        state: state,
        verifier: verifier,
        redirectUri: redirectUri,
        createdAt: Date.now()
      });
      const authorization = new URL("https://auth.deriv.com/oauth2/auth");
      authorization.searchParams.set("response_type", "code");
      authorization.searchParams.set("client_id", this.env.DERIV_CLIENT_ID);
      authorization.searchParams.set("redirect_uri", redirectUri);
      authorization.searchParams.set("scope", "trade");
      authorization.searchParams.set("state", state);
      authorization.searchParams.set("code_challenge", challenge);
      authorization.searchParams.set("code_challenge_method", "S256");
      return Response.json({ ok: true, authorizationUrl: authorization.toString() });
    }

    if (request.method === "POST" && url.pathname === "/auth/callback") {
      const body = await request.json();
      if (body.error) {
        await this.ctx.storage.delete("oauth_pending");
        const message = "Deriv returned an authorization error: " + String(body.errorDescription || body.error).slice(0, 220);
        await this.ctx.storage.put("oauth_error", message);
        return jsonError(message, 400);
      }
      const pending = await this.ctx.storage.get("oauth_pending");
      await this.ctx.storage.delete("oauth_pending");
      if (!pending || !body.code || !body.state || body.state !== pending.state ||
          Date.now() - pending.createdAt > 10 * 60 * 1000 ||
          body.redirectUri !== pending.redirectUri) {
        const message = "OAuth callback could not be matched to this browser session. The login may have returned to a different hostname, or the login expired. Start again from the dashboard.";
        await this.ctx.storage.put("oauth_error", message);
        return jsonError(message, 400);
      }

      const form = new URLSearchParams();
      form.set("grant_type", "authorization_code");
      form.set("client_id", this.env.DERIV_CLIENT_ID);
      form.set("code", body.code);
      form.set("code_verifier", pending.verifier);
      form.set("redirect_uri", pending.redirectUri);
      if (this.env.DERIV_CLIENT_SECRET) form.set("client_secret", this.env.DERIV_CLIENT_SECRET);

      let tokenResponse;
      try {
        tokenResponse = await fetch("https://auth.deriv.com/oauth2/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString()
        });
      } catch {
        const message = "Could not reach Deriv's OAuth token service. Try again.";
        await this.ctx.storage.put("oauth_error", message);
        return jsonError(message, 502);
      }
      const tokenData = await tokenResponse.json().catch(() => ({}));
      if (!tokenResponse.ok || !tokenData.access_token) {
        const detail = tokenData.error_description || tokenData.error || "Token exchange was rejected.";
        const message = "Deriv sign-in failed: " + String(detail).slice(0, 180);
        await this.ctx.storage.put("oauth_error", message);
        return jsonError(message, 400);
      }

      // Store the access token in this browser session's Durable Object only. Never return it to page JavaScript.
      await this.ctx.storage.put("oauth_error", null);
      await this.ctx.storage.put("deriv_access_token", tokenData.access_token);
      await this.ctx.storage.put("deriv_token_expiry", Date.now() + Number(tokenData.expires_in || 0) * 1000);
      const accountResult = await this.loadAccounts(tokenData.access_token);
      if (!accountResult.ok) {
        await this.ctx.storage.put("deriv_accounts", []);
        await this.ctx.storage.put("deriv_account_load_error", accountResult.error);
        return Response.json({
          ok: true,
          connected: true,
          accountsLoaded: false,
          message: "Deriv authorization succeeded, but the Options account list failed: " + accountResult.error
        });
      }
      await this.ctx.storage.put("deriv_accounts", accountResult.accounts);
      const demo = accountResult.accounts.find((account) => account.account_type === "demo");
      await this.ctx.storage.put("deriv_selected_account", demo ? demo.account_id : null);
      if (accountResult.accounts.length === 0) {
        await this.ctx.storage.put("deriv_account_load_error", "Deriv authorised the app, but the Options accounts endpoint returned an empty list.");
      } else {
        await this.ctx.storage.delete("deriv_account_load_error");
      }
      return Response.json({
        ok: true,
        connected: true,
        accountsLoaded: true,
        accountCount: accountResult.accounts.length
      });
    }

    if (request.method === "GET" && url.pathname === "/api/status") {
      return this.accountStatus(true);
    }
    if (request.method === "POST" && url.pathname === "/api/refresh-accounts") {
      const token = await this.validToken();
      if (!token) return jsonError("Deriv session expired. Connect again.", 401);
      const refreshed = await this.loadAccounts(token);
      if (!refreshed.ok) {
        await this.ctx.storage.put("deriv_account_load_error", refreshed.error);
        return Response.json({ ok: false, error: refreshed.error }, { status: 502 });
      }
      await this.ctx.storage.put("deriv_accounts", refreshed.accounts);
      const currentSelected = await this.ctx.storage.get("deriv_selected_account");
      const stillAvailable = refreshed.accounts.some((account) => account.account_id === currentSelected && ["demo", "real"].includes(account.account_type));
      const nextDemo = refreshed.accounts.find((account) => account.account_type === "demo");
      if (!stillAvailable) await this.ctx.storage.put("deriv_selected_account", nextDemo ? nextDemo.account_id : null);
      if (refreshed.accounts.length === 0) {
        await this.ctx.storage.put("deriv_account_load_error", "Deriv authorised the app, but the Options accounts endpoint returned an empty list.");
      } else {
        await this.ctx.storage.delete("deriv_account_load_error");
      }
      return this.accountStatus(false);
    }

    if (request.method === "POST" && url.pathname === "/api/select-account") {
      const body = await request.json();
      const accounts = await this.ctx.storage.get("deriv_accounts") || [];
      const selected = accounts.find((account) => account.account_id === String(body.account_id || ""));
      if (!selected || !["demo", "real"].includes(selected.account_type)) {
        return jsonError("That account is not a supported Options demo or real account.", 404);
      }
      await this.ctx.storage.put("deriv_selected_account", selected.account_id);
      return this.accountStatus();
    }

    if (request.method === "POST" && url.pathname === "/api/otp") {
      const token = await this.validToken();
      if (!token) return jsonError("Deriv session expired. Connect again.", 401);
      const body = await request.json().catch(() => ({}));
      const accounts = await this.ctx.storage.get("deriv_accounts") || [];
      const selectedId = String(body.account_id || await this.ctx.storage.get("deriv_selected_account") || "");
      const selected = accounts.find((account) => account.account_id === selectedId);
      if (!selected || !["demo", "real"].includes(selected.account_type)) {
        return jsonError("Select a valid Options demo or real account before opening a trading session.", 403);
      }
      await this.ctx.storage.put("deriv_selected_account", selected.account_id);
      const response = await fetch(API_BASE + "/trading/v1/options/accounts/" + encodeURIComponent(selectedId) + "/otp", {
        method: "POST",
        headers: { "Authorization": "Bearer " + token }
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.data || !result.data.url) {
        return jsonError(apiError(result, "Could not obtain a Deriv account WebSocket session."), response.status || 502);
      }
      // The OTP URL is short-lived and one-time; it is returned only for immediate connection.
      return Response.json({ ok: true, url: result.data.url, expiresInSeconds: 120 });
    }

    if (request.method === "POST" && url.pathname === "/api/disconnect") {
      await this.ctx.storage.delete([
        "deriv_access_token",
        "deriv_token_expiry",
        "deriv_accounts",
        "deriv_selected_account",
        "oauth_pending",
        "oauth_error"
      ]);
      return Response.json({ ok: true, connected: false });
    }

    // The parent Worker validates the browser's Upgrade header before forwarding to this Durable Object.
    // This diagnostic route remains separate from Deriv account sessions.
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async validToken() {
    const token = await this.ctx.storage.get("deriv_access_token");
    const expiry = await this.ctx.storage.get("deriv_token_expiry");
    if (!token || !expiry || Date.now() >= expiry) return null;
    return token;
  }

  async loadAccounts(token) {
    const response = await fetch(API_BASE + "/trading/v1/options/accounts", {
      headers: { "Authorization": "Bearer " + token }
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) return { ok: false, error: "HTTP " + response.status + ": " + apiError(result, "Account request failed.") };
    const raw = result.data && Array.isArray(result.data.accounts)
      ? result.data.accounts
      : (Array.isArray(result.data) ? result.data
        : (result.data && result.data.account_id ? [result.data]
          : (Array.isArray(result.accounts) ? result.accounts : [])));
    const accounts = raw.map((item) => {
      const loginid = String(item.loginid || item.login_id || "");
      const rawType = String(item.account_type || item.type || item.accountType || "").toLowerCase();
      let accountType = "unknown";
      if (rawType.includes("demo") || rawType.includes("virtual") || item.is_virtual === true || /^VRTC/i.test(loginid)) accountType = "demo";
      else if (rawType.includes("real") || item.is_virtual === false || /^CR/i.test(loginid)) accountType = "real";
      const accountId = String(item.account_id || item.accountId || item.id || "");
      return {
        account_id: accountId,
        account_type: accountType,
        loginid: loginid,
        currency: String(item.currency || item.currency_code || ""),
        balance: typeof item.balance === "number" ? item.balance : null
      };
    }).filter((item) => item.account_id);
    return { ok: true, accounts: accounts };
  }

  async accountStatus(retryEmptyList) {
    const token = await this.validToken();
    let accounts = await this.ctx.storage.get("deriv_accounts") || [];
    if (!token) {
      const hadToken = Boolean(await this.ctx.storage.get("deriv_access_token"));
      return Response.json({
        ok: true,
        connected: false,
        expired: hadToken,
        accounts: [],
        selectedAccountId: null,
        message: hadToken ? "Deriv authorization expired. Connect again." : "No Deriv account connected.",
        authError: await this.ctx.storage.get("oauth_error") || null
      });
    }
    if (retryEmptyList && accounts.length === 0) {
      const refreshed = await this.loadAccounts(token);
      if (refreshed.ok) {
        accounts = refreshed.accounts;
        await this.ctx.storage.put("deriv_accounts", accounts);
        if (accounts.length > 0) {
          const demo = accounts.find((account) => account.account_type === "demo");
          await this.ctx.storage.put("deriv_selected_account", demo ? demo.account_id : null);
          await this.ctx.storage.delete("deriv_account_load_error");
        } else {
          await this.ctx.storage.put("deriv_account_load_error", "Deriv authorised the app, but the Options accounts endpoint returned an empty list.");
        }
      } else {
        await this.ctx.storage.put("deriv_account_load_error", refreshed.error);
      }
    }
    const selectedId = await this.ctx.storage.get("deriv_selected_account") || null;
    const selected = accounts.find((account) => account.account_id === selectedId) || null;
    const accountLoadError = await this.ctx.storage.get("deriv_account_load_error") || null;
    return Response.json({
      ok: true,
      connected: true,
      accounts: accounts,
      selectedAccountId: selectedId,
      selectedAccount: selected,
      accountLoadError: accountLoadError,
      tradingMode: selected ? (selected.account_type === "real" ? "manual-real" : "manual-demo") : "account-not-selected"
    });
  }

  webSocketMessage(socket, message) {
    if (message === "hello") {
      socket.send(JSON.stringify({
        type: "connected",
        service: "over5-digit-api",
        durableObject: "TradingSession",
        tradingEnabled: false,
        message: "Durable Object connection test passed."
      }));
      return;
    }
    if (message === "ping") {
      socket.send(JSON.stringify({ type: "pong", tradingEnabled: false }));
      return;
    }
    socket.send(JSON.stringify({ type: "received", tradingEnabled: false }));
  }

  webSocketClose(socket, code, reason) {
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      try { socket.close(code, reason); } catch { /* already closed */ }
    }
  }

  webSocketError(socket, error) {
    console.error("Durable Object WebSocket error", error);
  }
}

function apiError(result, fallback) {
  if (result && Array.isArray(result.errors) && result.errors[0] && result.errors[0].message) return result.errors[0].message;
  if (result && result.error && result.error.message) return result.error.message;
  return fallback;
}
