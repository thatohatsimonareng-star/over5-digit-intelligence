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

const ACCESS_COOKIE = "nare_access";
const ACCESS_SESSION_SECONDS = 60 * 60 * 24 * 30;

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}
function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[char]);
}
async function callAccessControl(env, request, path, method, body) {
  if (!env.ACCESS_CONTROL) throw new Error("Access-control Durable Object is not configured.");
  const id = env.ACCESS_CONTROL.idFromName("nare-access-global");
  const headers = new Headers({ "Content-Type": "application/json" });
  const cookie = request.headers.get("Cookie");
  if (cookie) headers.set("Cookie", cookie);
  const init = { method: method || "GET", headers: headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return env.ACCESS_CONTROL.get(id).fetch(new Request("https://access.internal" + path, init));
}
async function currentAccessUser(env, request) {
  const response = await callAccessControl(env, request, "/session", "GET");
  if (!response.ok) return null;
  const result = await response.json().catch(() => ({}));
  return result.authenticated ? result.user : null;
}
async function sendAccessEmail(env, to, subject, html, replyTo) {
  if (!env.GMAIL_RELAY_URL || !env.GMAIL_RELAY_SECRET || !to) {
    throw new Error("Gmail notifications are not configured. Set GMAIL_RELAY_URL and GMAIL_RELAY_SECRET in Cloudflare Worker settings.");
  }
  const response = await fetch(env.GMAIL_RELAY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: env.GMAIL_RELAY_SECRET,
      to: to,
      subject: subject,
      html: html,
      replyTo: replyTo || env.ADMIN_EMAIL || ""
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    throw new Error(result.error || ("Gmail relay returned HTTP " + response.status));
  }
  return result;
}
function accessJsonError(message, status) {
  return Response.json({ ok: false, error: message }, {
    status: status || 400,
    headers: { "Cache-Control": "no-store" }
  });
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


    if (request.method === "POST" && url.pathname === "/api/payment/request") {
      if (origin && origin !== url.origin) return accessJsonError("Cross-origin request rejected.", 403);
      if (!env.ACCESS_CONTROL) return accessJsonError("Access control is not configured.", 503);
      if (!env.ADMIN_EMAIL || !env.GMAIL_RELAY_URL || !env.GMAIL_RELAY_SECRET) {
        return accessJsonError("Payment requests are temporarily unavailable. Please contact the administrator.", 503);
      }
      let body;
      try { body = await request.json(); } catch { return accessJsonError("Enter your registered email and choose a payment method.", 400); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return accessJsonError("Enter your registered email and choose a payment method.", 400);
      const email = normalizeEmail(body.email);
      const paymentMethod = String(body.paymentMethod || "").trim();
      const allowedMethods = new Set([
        "Bank transfer / EFT",
        "Luno crypto",
        "Skrill",
        "USD payment"
      ]);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        return accessJsonError("Enter the email address you used to register.", 400);
      }
      if (!allowedMethods.has(paymentMethod)) return accessJsonError("Choose one of the listed payment methods.", 400);
      try {
        const accessResponse = await callAccessControl(env, request, "/payment/registered-user", "POST", {
          email: email,
          paymentMethod: paymentMethod
        });
        const registered = await accessResponse.json().catch(() => ({}));
        if (!accessResponse.ok) return Response.json(registered, { status: accessResponse.status, headers: { "Cache-Control": "no-store" } });
        const user = registered.user;
        const amount = paymentMethod === "USD payment" ? "US$20" :
          paymentMethod === "Skrill" ? "R350 or US$20" :
          paymentMethod === "Luno crypto" ? "R350 equivalent at the exchange rate when payment is made" : "R350";
        const paymentUrl = url.origin + "/payment";
        await sendAccessEmail(
          env,
          normalizeEmail(env.ADMIN_EMAIL),
          "Nare payment details request — " + paymentMethod,
          "<div style=\\"font-family:Arial,sans-serif;line-height:1.6;color:#172033\\">" +
            "<h2>New payment details request</h2>" +
            "<p><b>Registered name:</b> " + escapeHtml(user.name) + "</p>" +
            "<p><b>Registered email:</b> " + escapeHtml(user.email) + "</p>" +
            "<p><b>Account status:</b> " + escapeHtml(user.status) + "</p>" +
            "<p><b>Preferred payment method:</b> " + escapeHtml(paymentMethod) + "</p>" +
            "<p><b>Fee:</b> " + escapeHtml(amount) + "</p>" +
            "<p>The member has requested receiving details. Reply directly to this email to send the correct payment instructions to their registered email address.</p>" +
            "<p><a href=\\"" + escapeHtml(paymentUrl) + "\\">Open Nare payment page</a></p>" +
          "</div>",
          user.email
        );
        return Response.json({
          ok: true,
          message: "Your payment details request has been sent. The administrator will reply to your registered email address with the correct instructions."
        }, { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        console.error("Payment details request failed: " + String(error && error.message || error));
        return accessJsonError("We could not send your payment details request. Please try again later.", 502);
      }
    }

    // Registration and manual approval endpoints.
    if (url.pathname.startsWith("/api/access/")) {
      if (origin && origin !== url.origin) return accessJsonError("Cross-origin request rejected.", 403);
      if (!env.ACCESS_CONTROL) return accessJsonError("Access control is not deployed yet. Please contact the site administrator.", 503);

      if (request.method === "POST" && url.pathname === "/api/access/register") {
        if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD || !env.GMAIL_RELAY_URL || !env.GMAIL_RELAY_SECRET) {
          return accessJsonError("The administrator has not finished configuring Gmail notifications. Registration is temporarily unavailable.", 503);
        }
        let body;
        try { body = await request.json(); } catch { return accessJsonError("Enter valid registration details.", 400); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return accessJsonError("Enter valid registration details.", 400);
        const email = normalizeEmail(body.email);
        if (email && email === normalizeEmail(env.ADMIN_EMAIL)) {
          return accessJsonError("This email is reserved for administrator sign-in.", 400);
        }
        const response = await callAccessControl(env, request, "/register", "POST", body);
        const result = await response.json().catch(() => ({}));
        if (!response.ok) return Response.json(result, { status: response.status, headers: { "Cache-Control": "no-store" } });
        let notificationSent = false;
        let notificationError = null;
        try {
          const loginUrl = url.origin + "/login";
          await sendAccessEmail(
            env,
            normalizeEmail(env.ADMIN_EMAIL),
            "New Nare Trading Signal Provider registration",
            "<div style=\"font-family:Arial,sans-serif;line-height:1.6;color:#172033\">" +
              "<h2>New registration awaiting approval</h2>" +
              "<p><b>Name:</b> " + escapeHtml(result.user.name) + "</p>" +
              "<p><b>Email:</b> " + escapeHtml(result.user.email) + "</p>" +
              "<p><b>Registered:</b> " + new Date(result.user.createdAt).toISOString() + "</p>" +
              "<p>Sign in to the administrator portal to approve or reject this account:</p>" +
              "<p><a href=\"" + escapeHtml(loginUrl) + "\">Open administrator portal</a></p>" +
            "</div>"
          );
          notificationSent = true;
        } catch (error) {
          notificationError = String(error?.message || error);
          console.error("Registration notification failed", notificationError);
        }
        return Response.json({
          ok: true,
          user: result.user,
          notificationSent: notificationSent,
          message: notificationSent
            ? "Registration received. The administrator has been notified. Your access will remain locked until approval."
            : "Registration was saved, but the administrator notification could not be sent. Please contact the site administrator."
        }, { status: 201, headers: { "Cache-Control": "no-store" } });
      }

      if (request.method === "POST" && url.pathname === "/api/access/login") {
        let body;
        try { body = await request.json(); } catch { return accessJsonError("Enter your email and password.", 400); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return accessJsonError("Enter your email and password.", 400);
        const email = normalizeEmail(body.email);
        if (email && email === normalizeEmail(env.ADMIN_EMAIL)) {
          if (!env.ADMIN_PASSWORD || String(body.password || "") !== String(env.ADMIN_PASSWORD)) {
            return accessJsonError("Administrator email or password is incorrect.", 401);
          }
          const response = await callAccessControl(env, request, "/admin-session", "POST", { email: email });
          const headers = new Headers(response.headers);
          headers.set("Cache-Control", "no-store");
          return new Response(response.body, { status: response.status, headers: headers });
        }
        const response = await callAccessControl(env, request, "/login", "POST", body);
        const headers = new Headers(response.headers);
        headers.set("Cache-Control", "no-store");
        return new Response(response.body, { status: response.status, headers: headers });
      }

      if (request.method === "POST" && url.pathname === "/api/access/activate") {
        let body;
        try { body = await request.json(); } catch { return accessJsonError("Enter your email, password and activation code.", 400); }
        const response = await callAccessControl(env, request, "/activate", "POST", body);
        const headers = new Headers(response.headers);
        headers.set("Cache-Control", "no-store");
        return new Response(response.body, { status: response.status, headers: headers });
      }

      if (request.method === "GET" && url.pathname === "/api/access/me") {
        const response = await callAccessControl(env, request, "/session", "GET");
        const headers = new Headers(response.headers);
        headers.set("Cache-Control", "no-store");
        return new Response(response.body, { status: response.status, headers: headers });
      }

      if (request.method === "POST" && url.pathname === "/api/access/logout") {
        const response = await callAccessControl(env, request, "/logout", "POST", {});
        const headers = new Headers(response.headers);
        headers.set("Cache-Control", "no-store");
        return new Response(response.body, { status: response.status, headers: headers });
      }

      if (request.method === "GET" && url.pathname === "/api/access/admin/pending") {
        const response = await callAccessControl(env, request, "/admin/pending", "GET");
        const headers = new Headers(response.headers);
        headers.set("Cache-Control", "no-store");
        return new Response(response.body, { status: response.status, headers: headers });
      }

      if (request.method === "POST" && url.pathname === "/api/access/admin/approve") {
        let body;
        try { body = await request.json(); } catch { return accessJsonError("Select a pending account.", 400); }
        const response = await callAccessControl(env, request, "/admin/approve", "POST", body);
        const result = await response.json().catch(() => ({}));
        if (!response.ok) return Response.json(result, { status: response.status, headers: { "Cache-Control": "no-store" } });
        let emailSent = false;
        try {
          await sendAccessEmail(
            env,
            result.user.email,
            "Your Nare Trading Signal Provider one-time access code",
            "<div style=\"font-family:Arial,sans-serif;line-height:1.6;color:#172033\">" +
              "<h2>Your access has been approved</h2>" +
              "<p>Hello " + escapeHtml(result.user.name) + ",</p>" +
              "<p>Your account is approved. Use the following one-time code with your registered email and password to activate your access:</p>" +
              "<p style=\"font-size:30px;font-weight:bold;letter-spacing:6px\">" + escapeHtml(result.activationCode) + "</p>" +
              "<p><b>This code is valid for 30 minutes, belongs only to " + escapeHtml(result.user.email) + ", and can be used once.</b></p>" +
              "<p><a href=\"" + escapeHtml(url.origin + "/login") + "\">Open Nare Trading Signal Provider</a></p>" +
            "</div>"
          );
          emailSent = true;
        } catch (error) { console.error("Activation code email failed", String(error?.message || error)); }
        return Response.json({
          ok: true, user: result.user, emailSent: emailSent,
          message: emailSent ? "Approved. A one-time activation code was emailed to the registered address."
            : "Approved, but the activation code email failed. Use Resend code from the administrator panel."
        }, { headers: { "Cache-Control": "no-store" } });
      }

      if (request.method === "POST" && url.pathname === "/api/access/admin/resend-code") {
        let body;
        try { body = await request.json(); } catch { return accessJsonError("Select an approved account.", 400); }
        const response = await callAccessControl(env, request, "/admin/resend-code", "POST", body);
        const result = await response.json().catch(() => ({}));
        if (!response.ok) return Response.json(result, { status: response.status, headers: { "Cache-Control": "no-store" } });
        let emailSent = false;
        try {
          await sendAccessEmail(
            env, result.user.email,
            "Your Nare Trading Signal Provider replacement access code",
            "<div style=\"font-family:Arial,sans-serif;line-height:1.6;color:#172033\">" +
              "<h2>Your new one-time access code</h2>" +
              "<p>Hello " + escapeHtml(result.user.name) + ",</p>" +
              "<p>Use this new code with your registered email and password to activate your account:</p>" +
              "<p style=\"font-size:30px;font-weight:bold;letter-spacing:6px\">" + escapeHtml(result.activationCode) + "</p>" +
              "<p><b>This code is valid for 30 minutes, belongs only to " + escapeHtml(result.user.email) + ", and can be used once. It replaces any earlier unused code.</b></p>" +
            "</div>"
          );
          emailSent = true;
        } catch (error) { console.error("Replacement activation code email failed", String(error?.message || error)); }
        return Response.json({ ok: true, user: result.user, emailSent: emailSent }, { headers: { "Cache-Control": "no-store" } });
      }

      if (request.method === "POST" && url.pathname === "/api/access/admin/reject") {
        let body;
        try { body = await request.json(); } catch { return accessJsonError("Select a pending account.", 400); }
        const response = await callAccessControl(env, request, "/admin/reject", "POST", body);
        const headers = new Headers(response.headers);
        headers.set("Cache-Control", "no-store");
        return new Response(response.body, { status: response.status, headers: headers });
      }
      return accessJsonError("Not found.", 404);
    }

    // Only approved users and the administrator can load the signal dashboard.
    if (request.method === "GET" && (url.pathname === "/login" || url.pathname === "/login.html")) {
      if (!env.ASSETS) return new Response("Login page is not configured.", { status: 503 });
      const loginUrl = new URL("/login", url.origin);
      return env.ASSETS.fetch(new Request(loginUrl.toString(), request));
    }
    if (request.method === "GET" && (url.pathname === "/payment" || url.pathname === "/payment.html")) {
      if (!env.ASSETS) return new Response("Payment information page is not configured.", { status: 503 });
      const paymentUrl = new URL("/payment", url.origin);
      return env.ASSETS.fetch(new Request(paymentUrl.toString(), request));
    }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const accessUser = await currentAccessUser(env, request).catch(() => null);
      if (!accessUser) return Response.redirect(new URL("/login", url.origin).toString(), 302);
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Dashboard assets unavailable.", { status: 503 });
    }

    const protectedRoutes = new Set([
      "/auth/start", "/api/status", "/api/select-account", "/api/refresh-accounts",
      "/api/otp", "/api/disconnect", "/session"
    ]);
    if (protectedRoutes.has(url.pathname)) {
      const accessUser = await currentAccessUser(env, request).catch(() => null);
      if (!accessUser) return accessJsonError("Please sign in with an approved account to use this platform.", 401);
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


export class AccessControl extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS nare_users (" +
        "email TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT NOT NULL, " +
        "password_hash TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, " +
        "approved_at INTEGER, activation_code_hash TEXT, activation_code_expires_at INTEGER, " +
        "activation_code_attempts INTEGER NOT NULL DEFAULT 0, activated_at INTEGER, " +
        "payment_request_at INTEGER, payment_request_method TEXT)"
      );
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS nare_sessions (" +
        "token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER NOT NULL)"
      );
      const userColumns = new Set(
        this.ctx.storage.sql.exec("PRAGMA table_info(nare_users)").toArray().map((column) => column.name)
      );
      if (!userColumns.has("activation_code_hash")) this.ctx.storage.sql.exec("ALTER TABLE nare_users ADD COLUMN activation_code_hash TEXT");
      if (!userColumns.has("activation_code_expires_at")) this.ctx.storage.sql.exec("ALTER TABLE nare_users ADD COLUMN activation_code_expires_at INTEGER");
      if (!userColumns.has("activation_code_attempts")) this.ctx.storage.sql.exec("ALTER TABLE nare_users ADD COLUMN activation_code_attempts INTEGER NOT NULL DEFAULT 0");
      if (!userColumns.has("activated_at")) this.ctx.storage.sql.exec("ALTER TABLE nare_users ADD COLUMN activated_at INTEGER");
      if (!userColumns.has("payment_request_at")) this.ctx.storage.sql.exec("ALTER TABLE nare_users ADD COLUMN payment_request_at INTEGER");
      if (!userColumns.has("payment_request_method")) this.ctx.storage.sql.exec("ALTER TABLE nare_users ADD COLUMN payment_request_method TEXT");
      this.ctx.storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS nare_users_status_idx ON nare_users(status, created_at)"
      );
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/register") return await this.register(request);
      if (request.method === "POST" && url.pathname === "/payment/registered-user") return await this.paymentRegisteredUser(request);
      if (request.method === "POST" && url.pathname === "/login") return await this.login(request);
      if (request.method === "POST" && url.pathname === "/activate") return await this.activate(request);
      if (request.method === "POST" && url.pathname === "/admin-session") {
        const body = await request.json();
        return await this.issueSession(normalizeEmail(body.email), "admin", "Platform administrator");
      }
      if (request.method === "GET" && url.pathname === "/session") {
        const user = await this.currentUser(request);
        return Response.json({ ok: true, authenticated: Boolean(user), user: user || null }, {
          headers: { "Cache-Control": "no-store" }
        });
      }
      if (request.method === "POST" && url.pathname === "/logout") return await this.logout(request);
      if (request.method === "GET" && url.pathname === "/admin/pending") {
        const admin = await this.requireAdmin(request);
        if (!admin) return accessJsonError("Administrator sign-in required.", 403);
        const users = this.ctx.storage.sql.exec(
          "SELECT email, name, created_at, status FROM nare_users " +
          "WHERE status = 'pending' OR (status = 'approved' AND activated_at IS NULL) " +
          "ORDER BY created_at ASC"
        ).toArray();
        return Response.json({ ok: true, users: users }, { headers: { "Cache-Control": "no-store" } });
      }
      if (request.method === "POST" && url.pathname === "/admin/approve") {
        const admin = await this.requireAdmin(request);
        if (!admin) return accessJsonError("Administrator sign-in required.", 403);
        const body = await request.json();
        const email = normalizeEmail(body.email);
        const user = this.ctx.storage.sql.exec(
          "SELECT email, name, created_at, status FROM nare_users WHERE email = ?",
          email
        ).toArray()[0];
        if (!user || user.status !== "pending") return accessJsonError("No pending account was found for that email.", 404);
        const activationCode = this.randomNumericCode(8);
        const activationCodeHash = await this.sha256(email + ":" + activationCode);
        const expiresAt = Date.now() + 30 * 60 * 1000;
        this.ctx.storage.sql.exec(
          "UPDATE nare_users SET status = 'approved', approved_at = ?, activation_code_hash = ?, " +
          "activation_code_expires_at = ?, activation_code_attempts = 0, activated_at = NULL " +
          "WHERE email = ? AND status = 'pending'",
          Date.now(), activationCodeHash, expiresAt, email
        );
        return Response.json({
          ok: true,
          user: user,
          activationCode: activationCode,
          activationCodeExpiresAt: expiresAt
        }, { headers: { "Cache-Control": "no-store" } });
      }
      if (request.method === "POST" && url.pathname === "/admin/resend-code") {
        const admin = await this.requireAdmin(request);
        if (!admin) return accessJsonError("Administrator sign-in required.", 403);
        const body = await request.json();
        const email = normalizeEmail(body.email);
        const user = this.ctx.storage.sql.exec(
          "SELECT email, name, status, activated_at FROM nare_users WHERE email = ?",
          email
        ).toArray()[0];
        if (!user || user.status !== "approved" || user.activated_at) {
          return accessJsonError("No approved account awaiting activation was found for that email.", 404);
        }
        const activationCode = this.randomNumericCode(8);
        const activationCodeHash = await this.sha256(email + ":" + activationCode);
        const expiresAt = Date.now() + 30 * 60 * 1000;
        this.ctx.storage.sql.exec(
          "UPDATE nare_users SET activation_code_hash = ?, activation_code_expires_at = ?, " +
          "activation_code_attempts = 0 WHERE email = ? AND status = 'approved' AND activated_at IS NULL",
          activationCodeHash, expiresAt, email
        );
        return Response.json({
          ok: true,
          user: user,
          activationCode: activationCode,
          activationCodeExpiresAt: expiresAt
        }, { headers: { "Cache-Control": "no-store" } });
      }
      if (request.method === "POST" && url.pathname === "/admin/reject") {
        const admin = await this.requireAdmin(request);
        if (!admin) return accessJsonError("Administrator sign-in required.", 403);
        const body = await request.json();
        const email = normalizeEmail(body.email);
        const result = this.ctx.storage.sql.exec(
          "UPDATE nare_users SET status = 'rejected' WHERE email = ? AND status = 'pending'",
          email
        );
        return Response.json({ ok: true, email: email }, { headers: { "Cache-Control": "no-store" } });
      }
      return accessJsonError("Not found.", 404);
    } catch (error) {
      console.error("AccessControl error: " + String(error && error.name || "Error") + ": " + String(error && error.message || error), error && error.stack ? String(error.stack) : "");
      return accessJsonError("The access service could not complete this request.", 500);
    }
  }

  async paymentRegisteredUser(request) {
    let body;
    try { body = await request.json(); } catch { return accessJsonError("Enter your registered email address.", 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return accessJsonError("Enter your registered email address.", 400);
    const email = normalizeEmail(body.email);
    const paymentMethod = String(body.paymentMethod || "").trim();
    const allowedMethods = new Set(["Bank transfer / EFT", "Luno crypto", "Skrill", "USD payment"]);
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email) || email.length > 254) {
      return accessJsonError("Enter the email address you used to register.", 400);
    }
    if (!allowedMethods.has(paymentMethod)) return accessJsonError("Choose one of the listed payment methods.", 400);
    const user = this.ctx.storage.sql.exec(
      "SELECT email, name, status, payment_request_at FROM nare_users WHERE email = ? AND status IN ('pending', 'approved')",
      email
    ).toArray()[0];
    if (!user) return accessJsonError("Please register first using this email address, then request payment details.", 404);
    const now = Date.now();
    if (user.payment_request_at && now - Number(user.payment_request_at) < 5 * 60 * 1000) {
      return accessJsonError("A payment details request was recently sent for this account. Please wait five minutes before requesting again.", 429);
    }
    this.ctx.storage.sql.exec(
      "UPDATE nare_users SET payment_request_at = ?, payment_request_method = ? WHERE email = ?",
      now, paymentMethod, email
    );
    return Response.json({
      ok: true,
      user: { email: user.email, name: user.name, status: user.status }
    }, { headers: { "Cache-Control": "no-store" } });
  }

  async register(request) {
    let body;
    try { body = await request.json(); } catch { return accessJsonError("Enter valid registration details.", 400); }
    const name = String(body.name || "").trim().replace(/\s+/g, " ").slice(0, 100);
    const email = normalizeEmail(body.email);
    const password = String(body.password || "");
    if (name.length < 2) return accessJsonError("Enter your full name.", 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return accessJsonError("Enter a valid email address.", 400);
    }
    if (password.length < 10 || password.length > 128) {
      return accessJsonError("Your password must be between 10 and 128 characters.", 400);
    }
    const existing = this.ctx.storage.sql.exec(
      "SELECT email, status FROM nare_users WHERE email = ?",
      email
    ).toArray()[0];
    if (existing) {
      if (existing.status === "rejected") return accessJsonError("This registration was declined. Contact the administrator.", 403);
      return accessJsonError("This email address has already registered. Try signing in or contact the administrator.", 409);
    }
    const salt = this.randomHex(16);
    const passwordHash = await this.passwordDigest(password, salt);
    const duplicate = this.ctx.storage.sql.exec(
      "SELECT email FROM nare_users WHERE email = ?",
      email
    ).toArray()[0];
    if (duplicate) return accessJsonError("This email address has already registered. Try signing in or contact the administrator.", 409);
    const createdAt = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO nare_users (email, name, salt, password_hash, status, created_at, approved_at) VALUES (?, ?, ?, ?, 'pending', ?, NULL)",
      email, name, salt, passwordHash, createdAt
    );
    return Response.json({
      ok: true,
      user: { email: email, name: name, status: "pending", createdAt: createdAt }
    }, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  async login(request) {
    let body;
    try { body = await request.json(); } catch { return accessJsonError("Enter your email and password.", 400); }
    const email = normalizeEmail(body.email);
    const password = String(body.password || "");
    const user = this.ctx.storage.sql.exec(
      "SELECT email, name, salt, password_hash, status, activated_at FROM nare_users WHERE email = ?",
      email
    ).toArray()[0];
    if (!user) return accessJsonError("Email or password is incorrect.", 401);
    const suppliedHash = await this.passwordDigest(password, user.salt);
    if (!this.constantTimeEqual(suppliedHash, user.password_hash)) {
      return accessJsonError("Email or password is incorrect.", 401);
    }
    if (user.status === "pending") {
      return Response.json({ ok: false, status: "pending", error: "Your registration is awaiting administrator approval. The dashboard will unlock once your email is approved." }, {
        status: 403, headers: { "Cache-Control": "no-store" }
      });
    }
    if (user.status !== "approved") return accessJsonError("This account is not approved. Contact the administrator.", 403);
    if (!user.activated_at) {
      return Response.json({
        ok: false,
        status: "activation_required",
        email: email,
        error: "Your account is approved. Enter the one-time activation code sent to your registered email address."
      }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    return this.issueSession(email, "user", user.name);
  }

  async activate(request) {
    let body;
    try { body = await request.json(); } catch { return accessJsonError("Enter your email, password and activation code.", 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return accessJsonError("Enter your email, password and activation code.", 400);
    const email = normalizeEmail(body.email);
    const password = String(body.password || "");
    const code = String(body.code || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{8}$/.test(code)) {
      return accessJsonError("Enter the registered email address and the 8-digit code.", 400);
    }
    const user = this.ctx.storage.sql.exec(
      "SELECT email, name, salt, password_hash, status, activation_code_hash, " +
      "activation_code_expires_at, activation_code_attempts, activated_at FROM nare_users WHERE email = ?",
      email
    ).toArray()[0];
    if (!user || user.status !== "approved") return accessJsonError("This email does not have an approved account.", 403);
    if (user.activated_at) return accessJsonError("This one-time code has already been used. Sign in with your password.", 409);
    const suppliedPasswordHash = await this.passwordDigest(password, user.salt);
    if (!this.constantTimeEqual(suppliedPasswordHash, user.password_hash)) return accessJsonError("Email or password is incorrect.", 401);
    if (!user.activation_code_hash || !user.activation_code_expires_at || Date.now() >= user.activation_code_expires_at) {
      return accessJsonError("This activation code is expired or unavailable. Contact the administrator to resend it.", 410);
    }
    if (Number(user.activation_code_attempts || 0) >= 5) {
      return accessJsonError("Too many incorrect code attempts. Contact the administrator to request a new code.", 429);
    }
    const suppliedCodeHash = await this.sha256(email + ":" + code);
    if (!this.constantTimeEqual(suppliedCodeHash, user.activation_code_hash)) {
      const attempts = Number(user.activation_code_attempts || 0) + 1;
      this.ctx.storage.sql.exec(
        "UPDATE nare_users SET activation_code_attempts = ? WHERE email = ? AND activated_at IS NULL",
        attempts, email
      );
      return accessJsonError(
        attempts >= 5 ? "Too many incorrect code attempts. Contact the administrator to request a new code." : "The activation code is incorrect. Check the code sent to your registered email.",
        attempts >= 5 ? 429 : 401
      );
    }
    this.ctx.storage.sql.exec(
      "UPDATE nare_users SET activated_at = ?, activation_code_hash = NULL, activation_code_expires_at = NULL, activation_code_attempts = 0 " +
      "WHERE email = ? AND status = 'approved' AND activated_at IS NULL AND activation_code_hash = ?",
      Date.now(), email, user.activation_code_hash
    );
    const redeemed = this.ctx.storage.sql.exec("SELECT changes() AS changed").toArray()[0];
    if (!redeemed || Number(redeemed.changed) !== 1) {
      return accessJsonError("This activation code has already been used or replaced. Sign in again or request a new code.", 409);
    }
    return this.issueSession(email, "user", user.name);
  }

  async issueSession(email, role, name) {
    const token = this.randomHex(32);
    const tokenHash = await this.sha256(token);
    const expiresAt = Date.now() + ACCESS_SESSION_SECONDS * 1000;
    this.ctx.storage.sql.exec("DELETE FROM nare_sessions WHERE expires_at <= ?", Date.now());
    this.ctx.storage.sql.exec(
      "INSERT INTO nare_sessions (token_hash, email, role, expires_at) VALUES (?, ?, ?, ?)",
      tokenHash, email, role, expiresAt
    );
    const headers = new Headers({ "Cache-Control": "no-store" });
    headers.append("Set-Cookie", ACCESS_COOKIE + "=" + token +
      "; Path=/; Max-Age=" + ACCESS_SESSION_SECONDS +
      "; Secure; HttpOnly; SameSite=Lax");
    return Response.json({
      ok: true,
      user: { email: email, name: name, role: role, status: role === "admin" ? "approved" : "approved" }
    }, { headers: headers });
  }

  async logout(request) {
    const token = this.readCookie(request, ACCESS_COOKIE);
    if (token) {
      const tokenHash = await this.sha256(token);
      this.ctx.storage.sql.exec("DELETE FROM nare_sessions WHERE token_hash = ?", tokenHash);
    }
    const headers = new Headers({ "Cache-Control": "no-store" });
    headers.append("Set-Cookie", ACCESS_COOKIE + "=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax");
    return Response.json({ ok: true }, { headers: headers });
  }

  async currentUser(request) {
    const token = this.readCookie(request, ACCESS_COOKIE);
    if (!token) return null;
    const tokenHash = await this.sha256(token);
    const session = this.ctx.storage.sql.exec(
      "SELECT email, role, expires_at FROM nare_sessions WHERE token_hash = ? AND expires_at > ?",
      tokenHash, Date.now()
    ).toArray()[0];
    if (!session) return null;
    if (session.role === "admin") {
      return { email: session.email, name: "Platform administrator", role: "admin", status: "approved" };
    }
    const user = this.ctx.storage.sql.exec(
      "SELECT email, name, status, activated_at FROM nare_users WHERE email = ?",
      session.email
    ).toArray()[0];
    if (!user || user.status !== "approved" || !user.activated_at) {
      this.ctx.storage.sql.exec("DELETE FROM nare_sessions WHERE token_hash = ?", tokenHash);
      return null;
    }
    return { email: user.email, name: user.name, role: "user", status: user.status };
  }

  async requireAdmin(request) {
    const user = await this.currentUser(request);
    return user && user.role === "admin" ? user : null;
  }

  readCookie(request, name) {
    const cookie = request.headers.get("Cookie") || "";
    const match = cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([A-Za-z0-9_-]+)"));
    return match ? match[1] : null;
  }

  randomHex(length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  }

  randomNumericCode(length) {
    const value = crypto.getRandomValues(new Uint32Array(1))[0] % (10 ** length);
    return String(value).padStart(length, "0");
  }

  async sha256(value) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
  }

  async passwordDigest(password, saltHex) {
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]
    );
    const bits = await crypto.subtle.deriveBits({
      name: "PBKDF2",
      salt: new Uint8Array(saltHex.match(/.{2}/g).map((byte) => parseInt(byte, 16))),
      iterations: 100000,
      hash: "SHA-256"
    }, key, 256);
    return Array.from(new Uint8Array(bits), (value) => value.toString(16).padStart(2, "0")).join("");
  }

  constantTimeEqual(first, second) {
    if (typeof first !== "string" || typeof second !== "string" || first.length !== second.length) return false;
    let difference = 0;
    for (let index = 0; index < first.length; index++) {
      difference |= first.charCodeAt(index) ^ second.charCodeAt(index);
    }
    return difference === 0;
  }
}


function apiError(result, fallback) {
  if (result && Array.isArray(result.errors) && result.errors[0] && result.errors[0].message) return result.errors[0].message;
  if (result && result.error && result.error.message) return result.error.message;
  return fallback;
}
