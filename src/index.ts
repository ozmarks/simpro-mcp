#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import express, { type Request, type Response } from "express";
import {
  McpServer,
  createMcpHandler,
  validateHostHeader,
  validateOriginHeader,
  type AuthInfo,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { requireBearerAuth } from "@modelcontextprotocol/express";
import { loadConfig, type Config, type BrokerConfig } from "./config.js";
import { SimproClient } from "./simproClient.js";
import { registerTools, formatUpdateNotice, SERVER_INSTRUCTIONS } from "./tools.js";
import { VersionChecker } from "./versionCheck.js";
import { brokerRouter, verifyBrokerAccessToken } from "./auth/broker.js";
import { ClientCredentialsProvider } from "./auth/simproToken.js";
import { AuthCodeProvider } from "./auth/authCodeProvider.js";
import type { TokenProvider } from "./simproClient.js";
import { sharedDownloadStore, serveDownload, DOWNLOAD_PATH_PREFIX } from "./downloads.js";

function log(msg: string): void {
  console.error(`[${new Date().toISOString()}] ${msg}`);
}

const REDACTED_QUERY_PARAMS = new Set(["code", "token", "access_token", "refresh_token", "client_secret"]);

function redactUrl(rawUrl: string): string {
  // A download URL's path is its own credential.
  if (rawUrl.startsWith(DOWNLOAD_PATH_PREFIX)) return `${DOWNLOAD_PATH_PREFIX}REDACTED`;
  try {
    const u = new URL(rawUrl, "http://localhost");
    let touched = false;
    for (const key of u.searchParams.keys()) {
      if (REDACTED_QUERY_PARAMS.has(key.toLowerCase())) {
        u.searchParams.set(key, "REDACTED");
        touched = true;
      }
    }
    if (!touched) return rawUrl;
    return `${u.pathname}${u.search}`;
  } catch {
    return rawUrl;
  }
}

function accessLog(req: IncomingMessage, res: ServerResponse, startedAt: number): void {
  const ms = Date.now() - startedAt;
  const remote = req.socket.remoteAddress ?? "-";
  log(`${remote} ${req.method ?? "-"} ${redactUrl(req.url ?? "-")} ${res.statusCode} ${ms}ms`);
}

function envList(name: string): string[] {
  return (process.env[name] ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Allow-list entries may be written as hostnames, host:port, or full origins; the SDK validators
// compare hostnames only (port-agnostic), so reduce each entry to its hostname.
function toHostname(entry: string): string {
  try {
    return new URL(entry.includes("://") ? entry : `http://${entry}`).hostname;
  } catch {
    return entry;
  }
}

type Rejection = { status: number; message: string };

// DNS-rebinding protection: engages only when an allow-list is configured. Checks Host against the
// host list and (when present) Origin against the origin list; a missing Origin passes, since only
// browsers send one.
function rebindingGuard(extraHosts: string[] = []): (req: IncomingMessage) => Rejection | undefined {
  const hosts = [...new Set([...extraHosts, ...envList("MCP_ALLOWED_HOSTS")].map(toHostname))];
  const origins = [...new Set(envList("MCP_ALLOWED_ORIGINS").map(toHostname))];
  if (hosts.length === 0 && origins.length === 0) return () => undefined;
  return (req) => {
    if (hosts.length > 0) {
      const r = validateHostHeader(req.headers.host, hosts);
      if (!r.ok) return { status: 403, message: r.message };
    }
    if (origins.length > 0) {
      const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
      const r = validateOriginHeader(origin, origins);
      if (!r.ok) return { status: 403, message: r.message };
    }
    return undefined;
  };
}

function jsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function buildServer(client: SimproClient, cfg: Config, versionChecker?: VersionChecker): McpServer {
  const server = new McpServer(
    { name: "simpro-mcp-server", version: cfg.version },
    { instructions: SERVER_INSTRUCTIONS },
  );
  registerTools(server, client, cfg, versionChecker);
  return server;
}

// Start the periodic version check (opt-out via SIMPRO_VERSION_CHECK=off). Returns the checker so
// stdio can surface its result on a tool result; HTTP/broker only log, so they ignore the return.
function startVersionCheck(cfg: Config, surface: "result" | "log"): VersionChecker | undefined {
  if (!cfg.versionCheckEnabled) return undefined;
  const checker = new VersionChecker(cfg.version, cfg.versionCheckUrl);
  let logged = false;
  checker.start(
    surface === "log"
      ? (u) => {
          if (logged) return; // log once per process, not every interval
          logged = true;
          log(`update available — ${formatUpdateNotice(u)}`);
        }
      : undefined,
  );
  return checker;
}

function bearerFrom(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(header);
  return m ? m[1].trim() : undefined;
}

// Fits an upload_attachment_chunk call: 600 KB decoded is ~800 KB of base64 plus the envelope.
const MAX_REQUEST_BYTES = 1536 * 1024;

// One handler per process; its factory builds a fresh server + client per request, so each request
// carries only its own bearer (auth isolation). Serves 2026-07-28 traffic and, via the stateless
// legacy fallback, 2025-era clients. Modern responses are plain JSON unless a tool emits a
// notification before its result (the default "auto" mode); legacy responses come back as SSE.
function mcpHandler(cfg: Config, bearerOf: (ctx: McpRequestContext) => string | undefined) {
  return createMcpHandler(
    (ctx) => buildServer(new SimproClient(cfg, bearerOf(ctx), false), cfg),
    {
      maxRequestBodySize: MAX_REQUEST_BYTES,
      onerror: (err) => console.error("MCP handler error:", err),
    },
  );
}

async function runStdio(cfg: Config): Promise<void> {
  // No listener on stdio, so nothing could serve a download URL: forms come back as base64.
  cfg = { ...cfg, downloadBaseUrl: undefined };
  const provider = buildStdioProvider(cfg);

  if (provider instanceof AuthCodeProvider && !provider.hasCachedAuth()) {
    log("no cached Simpro session — starting authorization_code login.");
    await provider.ensureInteractiveAuth();
  }

  // Built once: the factory below can run more than once per connection (e.g. a discarded
  // server/discover probe), and the client holds the long-lived token cache.
  const client = new SimproClient(cfg, undefined, true, provider);
  const versionChecker = startVersionCheck(cfg, "result");
  serveStdio(() => buildServer(client, cfg, versionChecker));
  const authLabel =
    provider instanceof AuthCodeProvider
      ? "oauth authorization_code"
      : provider
        ? "oauth client_credentials"
        : cfg.apiKey
          ? "api key"
          : "none";
  log(`simpro-mcp-server started on stdio (auth: ${authLabel})`);
}

function buildStdioProvider(cfg: Config): TokenProvider | undefined {
  if (cfg.authMode === "api_key") return undefined;
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error(
      `SIMPRO_AUTH_MODE=${cfg.authMode} needs BOTH SIMPRO_CLIENT_ID and SIMPRO_CLIENT_SECRET ` +
        "(or set SIMPRO_AUTH_MODE=api_key to use SIMPRO_API_KEY).",
    );
  }
  if (cfg.apiKey) {
    log(`SIMPRO_CLIENT_ID/SECRET set — using OAuth ${cfg.authMode}; SIMPRO_API_KEY is ignored.`);
  }
  return cfg.authMode === "authorization_code"
    ? new AuthCodeProvider(cfg)
    : new ClientCredentialsProvider(cfg.tokenUrl, cfg.clientId, cfg.clientSecret);
}

// The same process-wide store the get_form tool writes to.
function downloadStore(cfg: Config) {
  return sharedDownloadStore({ ttlMs: cfg.downloadTtlMs, memoryBytes: cfg.downloadMemoryBytes });
}

async function runHttp(cfg: Config): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "0.0.0.0";
  const path = process.env.MCP_PATH ?? "/mcp";

  log(`simpro-mcp-server starting (proxy) — binding ${host}:${port}, mcp path ${path}`);
  startVersionCheck(cfg, "log");

  const guard = rebindingGuard();
  const serve = toNodeHandler(
    mcpHandler(cfg, (ctx) => bearerFrom(ctx.requestInfo?.headers.get("authorization"))),
    { maxRequestBodySize: MAX_REQUEST_BYTES, onerror: (err) => console.error("HTTP request error:", err) },
  );

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const startedAt = Date.now();
    res.on("finish", () => accessLog(req, res, startedAt));
    try {
      const url = new URL(req.url ?? "/", "http://localhost");

      if (url.pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
        return;
      }

      if (url.pathname.startsWith(DOWNLOAD_PATH_PREFIX)) {
        serveDownload(downloadStore(cfg), req.method ?? "GET", url.pathname, res);
        return;
      }

      if (url.pathname !== path) {
        res.writeHead(404, { "Content-Type": "application/json" })
          .end(JSON.stringify({ error: "not found" }));
        return;
      }

      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        jsonRpcError(res, 405, -32000, "This stateless server only accepts POST.");
        return;
      }

      const rejected = guard(req);
      if (rejected) {
        jsonRpcError(res, rejected.status, -32000, rejected.message);
        return;
      }

      await serve(req, res);
    } catch (err) {
      console.error("HTTP request error:", err);
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  httpServer.on("error", (err) => {
    log(`simpro-mcp-server failed to start (proxy): ${(err as Error).message}`);
    process.exit(1);
  });

  httpServer.listen(port, host, () => {
    const addr = httpServer.address();
    const bound = typeof addr === "object" && addr ? `${addr.address}:${addr.port}` : `${host}:${port}`;
    log(`simpro-mcp-server started (proxy) — listening on http://${bound}${path} (stateless)`);
  });
}

async function runBrokerHttp(cfg: Config, broker: BrokerConfig): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "0.0.0.0";
  const path = process.env.MCP_PATH ?? "/mcp";
  const resourceMetadataUrl = `${broker.publicUrl}/.well-known/oauth-protected-resource`;
  const guard = rebindingGuard([new URL(broker.publicUrl).hostname]);
  const serve = toNodeHandler(
    mcpHandler(cfg, (ctx) => ctx.authInfo?.extra?.simproAccessToken as string | undefined),
    { maxRequestBodySize: MAX_REQUEST_BYTES, onerror: (err) => console.error("HTTP request error:", err) },
  );

  log(`simpro-mcp-server starting (broker) — binding ${host}:${port}, mcp path ${path}, public url ${broker.publicUrl}, resource ${broker.resourceUrl}`);
  startVersionCheck(cfg, "log");

  const app = express();
  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on("finish", () => accessLog(req, res, startedAt));
    next();
  });
  app.get("/healthz", (_req, res) => { res.type("text").send("ok"); });
  app.all(`${DOWNLOAD_PATH_PREFIX}*splat`, (req, res) => {
    serveDownload(downloadStore(cfg), req.method, req.path, res);
  });
  app.use(brokerRouter(broker));

  app.use(express.json({ limit: MAX_REQUEST_BYTES }));

  const verifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      return verifyBrokerAccessToken(broker, token);
    },
  };

  const rebinding = (req: Request, res: Response, next: () => void): void => {
    const rejected = guard(req);
    if (rejected) jsonRpcError(res, rejected.status, -32000, rejected.message);
    else next();
  };

  // requireBearerAuth puts the verified AuthInfo on req.auth; toNodeHandler forwards it to the
  // factory as ctx.authInfo. express.json() has already consumed the body, so pass it through.
  app.post(path, rebinding, requireBearerAuth({ verifier, resourceMetadataUrl }), async (req: Request, res: Response) => {
    await serve(req, res, req.body);
  });

  const httpServer = app.listen(port, host, () => {
    const addr = httpServer.address();
    const bound = typeof addr === "object" && addr ? `${addr.address}:${addr.port}` : `${host}:${port}`;
    log(`simpro-mcp-server started (broker) — listening on http://${bound}${path}`);
  });
  httpServer.on("error", (err) => {
    log(`simpro-mcp-server failed to start (broker): ${(err as Error).message}`);
    process.exit(1);
  });
}

async function main(): Promise<void> {
  const cfg = loadConfig();

  const transport = (process.env.SIMPRO_TRANSPORT ?? "stdio").toLowerCase();
  switch (transport) {
    case "stdio":
      await runStdio(cfg);
      return;
    case "proxy":
      if (cfg.apiKey) throw new Error(httpKeyGuard);
      await runHttp(cfg);
      return;
    case "broker":
      if (cfg.apiKey) throw new Error(httpKeyGuard);
      if (!cfg.broker) throw new Error(brokerConfigGuard);
      await runBrokerHttp(cfg, cfg.broker);
      return;
    default:
      throw new Error(`Unknown SIMPRO_TRANSPORT "${transport}" (expected stdio|proxy|broker).`);
  }
}

const brokerConfigGuard =
  "SIMPRO_TRANSPORT=broker requires PUBLIC_URL (plus SIMPRO_CLIENT_ID, " +
  "SIMPRO_CLIENT_SECRET, SIMPRO_AUTH_URL, SIMPRO_TOKEN_URL, TOKEN_SEAL_KEY).";

const httpKeyGuard =
  "Refusing to start: SIMPRO_API_KEY is set but the transport is HTTP. " +
  "HTTP requires per-request Authorization: Bearer tokens and must not " +
  "hold a static key. Unset SIMPRO_API_KEY for HTTP, or use stdio.";

main().catch((err) => {
  log(`simpro-mcp-server failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
