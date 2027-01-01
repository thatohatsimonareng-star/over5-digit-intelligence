import { DurableObject } from "cloudflare:workers";

const ALLOWED_ORIGINS = new Set([
  "https://thatohatsimonareng-star.github.io",
  "https://over5-digit-intelligence.thathatsi-monareng.workers.dev",
  "https://over5-digit-intelligence.thatohatsi-monareng.workers.dev"
]);

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const allowed = origin && ALLOWED_ORIGINS.has(origin);
  return {
    ...(allowed ? { "Access-Control-Allow-Origin": origin } : {}),
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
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
      }, {
        headers: {
          ...cors,
          "Cache-Control": "no-store"
        }
      });
    }

    if (url.pathname === "/session") {
      if (!origin || !ALLOWED_ORIGINS.has(origin)) {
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
