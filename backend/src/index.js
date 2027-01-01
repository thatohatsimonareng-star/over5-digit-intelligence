import { DurableObject } from "cloudflare:workers";

function isAllowedDashboardOrigin(origin) {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname === "thatohatsimonareng-star.github.io") return true;
    return /^over5-digit-intelligence\.[a-z0-9-]+\.workers\.dev$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

function corsHeaders() {
  // These GET endpoints expose only public service health/diagnostic metadata.
  // Keep them readable by the hosted dashboard; authenticated/session routes
  // still enforce an explicit Origin allow-list below.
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

    if (request.method === "GET" && url.pathname === "/diagnostics") {
      return Response.json({
        service: "over5-digit-api",
        requestOrigin: origin,
        dashboardOriginAccepted: isAllowedDashboardOrigin(origin),
        dashboardOriginPolicy: "GitHub Pages host or dedicated over5-digit-intelligence Worker",
        durableObjectBindingConfigured: Boolean(env.TRADING_SESSION),
        tradingEnabled: false
      }, {
        headers: {
          ...cors,
          "Cache-Control": "no-store"
        }
      });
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
      }, {
        headers: {
          ...cors,
          "Cache-Control": "no-store"
        }
      });
    }

    if (url.pathname === "/session") {
      if (!isAllowedDashboardOrigin(origin)) {
        return new Response("Origin not allowed", { status: 403 });
      }

      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required", { status: 426 });
      }

      const id = env.TRADING_SESSION.idFromName("main");
      return env.TRADING_SESSION.get(id).fetch(request);
    }

    return Response.json({
      service: "over5-digit-api",
      message: "Backend is online. Trading is not enabled."
    }, {
      headers: {
        "Cache-Control": "no-store",
        ...cors
      }
    });
  }
};

export class TradingSession extends DurableObject {
  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({
      type: "connected",
      service: "over5-digit-api",
      tradingEnabled: false,
      message: "Durable Object connection test passed."
    }));

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  webSocketMessage(socket, message) {
    if (message === "ping") {
      socket.send(JSON.stringify({ type: "pong" }));
      return;
    }
    socket.send(JSON.stringify({
      type: "received",
      tradingEnabled: false
    }));
  }

  webSocketClose(socket, code, reason) {
    try {
      socket.close(code, reason);
    } catch {
      // The peer may already have closed.
    }
  }
}
