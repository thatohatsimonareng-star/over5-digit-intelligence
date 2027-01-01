import { DurableObject } from "cloudflare:workers";

function isAllowedDashboardOrigin(origin) {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname === "thatohatsimonareng-star.github.io") return true;
    return /^over5-digit-intelligence\\.[a-z0-9-]+\\.workers\\.dev$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

function corsHeaders() {
  // Public health and diagnostic responses contain no account or trading data.
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store"
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders();
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      if (origin && !isAllowedDashboardOrigin(origin)) {
        return new Response("Origin not allowed", { status: 403 });
      }
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "over5-digit-api",
        stage: "infrastructure-bootstrap",
        durableObjects: "configured",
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
        websocketRoute: "/session",
        probeRoute: "/do-probe",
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
          headers: { ...cors, "Content-Type": response.headers.get("Content-Type") || "application/json" }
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

      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required", { status: 426 });
      }

      const id = env.TRADING_SESSION.idFromName("main");
      try {
        const response = await env.TRADING_SESSION.get(id).fetch(request);
        console.log("Durable Object WebSocket proxy response", response.status);
        return response;
      } catch (error) {
        console.error("Durable Object WebSocket proxy failed", error);
        return new Response("Durable Object WebSocket route failed", {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    return Response.json({
      service: "over5-digit-api",
      message: "Backend is online. Trading is not enabled."
    }, { headers: cors });
  }
};

export class TradingSession extends DurableObject {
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

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    // Use the documented Cloudflare WebSocketPair extraction pattern.
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);

    // The browser sends "hello" after the 101 handshake; the DO then greets it.
    return new Response(null, {
      status: 101,
      webSocket: client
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

    socket.send(JSON.stringify({
      type: "received",
      tradingEnabled: false
    }));
  }

  webSocketClose(socket, code, reason) {
    // Close codes 1005, 1006, and 1015 are reserved and cannot be sent.
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      try { socket.close(code, reason); } catch { /* already closed */ }
    }
  }

  webSocketError(socket, error) {
    console.error("Durable Object WebSocket error", error);
  }
}
