// Gemini Pilot Hub - HTTP 与 Stdio 入口网关
// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import http from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { collectQuotaPanelData, renderQuotaPanelHtml } from "../runtime/quota-panel.mjs";
import { terminals } from "../tools/terminal.mjs";
import { buildToolServer } from "../tools/index.mjs";
import { getAppContext } from "./app-context.mjs";

const LOOPBACK_SET = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const MAX_JSON_BODY = 10 * 1024 * 1024;

class AuthThrottleGuard {
  constructor({ windowMs = 60_000, maxPerIp = 30, maxGlobal = 120, maxKeys = 500 } = {}) {
    this.windowMs = windowMs;
    this.maxPerIp = maxPerIp;
    this.maxGlobal = maxGlobal;
    this.maxKeys = maxKeys;
    this.buckets = new Map();
    this.globalHits = 0;
    this.globalResetAt = 0;
  }

  isBlocked(clientKey) {
    const entry = this.buckets.get(clientKey);
    if (!entry) return false;
    if (Date.now() - entry.since > this.windowMs) {
      this.buckets.delete(clientKey);
      return false;
    }
    return entry.hits > this.maxPerIp;
  }

  recordFailure(clientKey) {
    const now = Date.now();
    if (now - this.globalResetAt > this.windowMs) {
      this.globalHits = 1;
      this.globalResetAt = now;
    } else {
      this.globalHits += 1;
    }

    if (this.buckets.size >= this.maxKeys && !this.buckets.has(clientKey)) {
      this.pruneExpired(now);
      if (this.buckets.size >= this.maxKeys) {
        const firstKey = this.buckets.keys().next().value;
        if (firstKey !== undefined) this.buckets.delete(firstKey);
      }
    }

    const prev = this.buckets.get(clientKey);
    const next = !prev || now - prev.since > this.windowMs
      ? { hits: 1, since: now }
      : { hits: prev.hits + 1, since: prev.since };
    this.buckets.set(clientKey, next);

    return next.hits > this.maxPerIp || this.globalHits > this.maxGlobal;
  }

  pruneExpired(now) {
    for (const [k, v] of this.buckets) {
      if (now - v.since > this.windowMs) this.buckets.delete(k);
    }
  }
}

class PilotHttpGateway {
  constructor(ctx) {
    this.ctx = ctx;
    this.throttle = new AuthThrottleGuard();
    this.exiting = false;
    this.server = http.createServer((req, res) => {
      this.routeRequest(req, res).catch((err) => this.handleUnexpectedError(res, err));
    });
    this.server.keepAliveTimeout = 65_000;
    this.server.headersTimeout = 66_000;
    this.server.requestTimeout = 120_000;
  }

  safeEqual(left, right) {
    const a = Buffer.from(String(left ?? ""), "utf8");
    const b = Buffer.from(String(right ?? ""), "utf8");
    if (a.length !== b.length) {
      crypto.timingSafeEqual(a, a);
      return false;
    }
    return crypto.timingSafeEqual(a, b);
  }

  currentAuthMode(cfg) {
    return String(cfg?.authMode ?? "").trim().toLowerCase() === "oauth2" ? "oauth2" : "legacy";
  }

  extractClientKey(req, cfg) {
    const peer = req.socket?.remoteAddress || "unknown";
    if (LOOPBACK_SET.has(peer) && cfg.trustProxyHeaders !== false) {
      const forwarded = req.headers["cf-connecting-ip"];
      if (typeof forwarded === "string" && forwarded.trim()) {
        return `cf:${forwarded.trim().slice(0, 64)}`;
      }
    }
    return peer;
  }

  sendJson(res, status, payload, extraHeaders = {}) {
    if (res.headersSent) return;
    res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
    res.end(JSON.stringify(payload));
  }

  sendHtml(res, status, html, extraHeaders = {}) {
    if (res.headersSent) return;
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      ...extraHeaders
    });
    res.end(html);
  }

  sendAuthDenied(res, throttled) {
    this.sendJson(
      res,
      throttled ? 429 : 403,
      { error: throttled ? "Too Many Requests" : "Forbidden" },
      throttled ? { "Retry-After": "60" } : {}
    );
  }

  maskPath(rawPath) {
    if (!rawPath || rawPath.length <= 10) return "/***";
    return `${rawPath.slice(0, 9)}****`;
  }

  verifyLegacyAuth(req, pathname, cfg) {
    const secretPath = String(cfg.secretPath || "").replace(/\/$/, "");
    const quotaPath = `${secretPath}/quota`;
    const isSecretPath = this.safeEqual(pathname, secretPath);
    const isQuotaPath = cfg.quotaPanelEnabled !== false && this.safeEqual(pathname, quotaPath);
    if (!isSecretPath && !isQuotaPath) return false;
    if (!cfg.requireBearerHeader) return true;
    return this.safeEqual(req.headers.authorization || "", `Bearer ${cfg.bearerToken}`);
  }

  isQuotaPanelPath(pathname, mode) {
    const cfg = this.ctx.getConfig();
    if (cfg.quotaPanelEnabled === false) return false;
    if (mode === "oauth2") return pathname === "/quota-panel";
    const secretPath = String(cfg.secretPath || "").replace(/\/$/, "");
    return Boolean(cfg.quotaPanelEnabled !== false && secretPath && pathname === `${secretPath}/quota`);
  }

  createRequestId(req) {
    const supplied = String(req.headers["x-request-id"] || "").trim();
    if (/^[A-Za-z0-9._:-]{1,96}$/.test(supplied)) return supplied;
    return `req_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`;
  }

  async readJsonPayload(req) {
    const buffers = [];
    let received = 0;
    for await (const piece of req) {
      received += piece.length;
      if (received > MAX_JSON_BODY) {
        return { errorStatus: 413, errorMessage: "Payload Too Large (max 10MB)" };
      }
      buffers.push(piece);
    }
    try {
      return { data: JSON.parse(Buffer.concat(buffers).toString("utf8")) };
    } catch {
      return { errorStatus: 400, errorMessage: "Invalid JSON payload" };
    }
  }

  async routeRequest(req, res) {
    this.ctx.sync();
    const cfg = this.ctx.getConfig();
    const requestId = this.createRequestId(req);
    res.setHeader("X-Request-Id", requestId);
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const mode = this.currentAuthMode(cfg);

    if (parsedUrl.pathname === "/health" && req.method === "GET") {
      this.sendJson(res, 200, {
        ok: true,
        service: "gemini-pilot-hub",
        version: this.ctx.APP_VERSION,
        platform: process.platform,
        authMode: mode,
        secretShield: cfg.secretShield !== false,
        sensitivePathGuard: cfg.sensitivePathGuard !== false,
        readOnlyMode: Boolean(cfg.readOnlyMode),
        disableShell: Boolean(cfg.disableShell)
      });
      return;
    }

    const clientKey = this.extractClientKey(req, cfg);
    if (this.throttle.isBlocked(clientKey)) {
      this.sendAuthDenied(res, true);
      return;
    }

    if (mode === "oauth2") {
      if (parsedUrl.pathname === "/oauth/register" && req.method === "POST") {
        if (this.throttle.recordFailure(clientKey)) {
          this.sendAuthDenied(res, true);
          return;
        }
      }
      try {
        if (await this.ctx.oauth2.handleOAuthHttp(req, res, parsedUrl)) return;
      } catch (err) {
        this.ctx.recordAudit("oauth_http_error", err?.message || String(err), { ok: false });
        this.sendJson(res, 500, { error: "server_error" });
        return;
      }
    }

    const principal = this.authenticateRequest(req, res, parsedUrl.pathname, mode, clientKey, cfg, requestId);
    if (!principal) return;

    if (this.isQuotaPanelPath(parsedUrl.pathname, mode)) {
      if (req.method !== "GET") {
        this.sendJson(res, 405, { error: "Method Not Allowed (quota panel is read-only)" }, { Allow: "GET" });
        return;
      }
      const data = collectQuotaPanelData(this.ctx.DATA_DIR, {
        maskText: (value) => {
          const masked = this.ctx.maskSecretValues(value, { enabled: cfg.secretShield !== false }).text;
          return masked
            .split(this.ctx.DATA_DIR).join("<data-dir>")
            .split(this.ctx.DATA_DIR.replaceAll("\\", "/")).join("<data-dir>");
        }
      });
      this.ctx.auditLogger.log("quota_panel", { accounts: data.accounts.length, errors: data.errors.length, imageOperations: data.imageOperations.length }, {
        ok: true,
        requestId,
        principal
      });
      this.sendHtml(res, 200, renderQuotaPanelHtml({ data, version: this.ctx.APP_VERSION, requestId }));
      return;
    }

    if (req.method !== "POST") {
      this.sendJson(res, 405, { error: "Method Not Allowed (stateless Streamable HTTP MCP)" });
      return;
    }

    let parsedBody;
    try {
      parsedBody = await this.readJsonPayload(req);
    } catch {
      this.sendJson(res, 400, { error: "Request stream error" });
      return;
    }
    if (parsedBody.errorStatus) {
      this.sendJson(res, parsedBody.errorStatus, { error: parsedBody.errorMessage });
      return;
    }

    await this.dispatchMcpPost(req, res, parsedBody.data, principal, requestId);
  }

  authenticateRequest(req, res, pathname, mode, clientKey, cfg, requestId = "") {
    if (mode === "oauth2") {
      if (pathname !== "/mcp" && pathname !== "/quota-panel") {
        this.sendAuthDenied(res, this.throttle.recordFailure(clientKey));
        return null;
      }
      const tokenResult = this.ctx.oauth2.verifyBearerToken(req.headers.authorization);
      if (!tokenResult.ok) {
        this.throttle.recordFailure(clientKey);
        const hint = tokenResult.expired ? "Access token expired" : "Bearer access token required";
        this.ctx.oauth2.sendWwwAuthenticate401(req, res, hint);
        return null;
      }
      return `oauth:${tokenResult.client_name || tokenResult.client_id}`;
    }

    if (this.verifyLegacyAuth(req, pathname, cfg)) {
      return "legacy:secretPath";
    }

    const throttled = this.throttle.recordFailure(clientKey);
    const code = throttled ? 429 : 403;
    this.ctx.pilotLogger.logJson("WARN", "http", { event: "auth_rejected", requestId, code, method: req.method, path: pathname, clientKey }, { toErrorFile: true });
    this.sendAuthDenied(res, throttled);
    return null;
  }

  async dispatchMcpPost(req, res, body, principal, requestId = "") {
    const mcpServer = buildToolServer(this.ctx, { principal, requestId });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      this.ctx.recordAudit("http_error", err?.message || String(err), { ok: false, requestId, principal });
      this.ctx.pilotLogger.logJson("ERROR", "http", { event: "mcp_transport_failure", requestId, principal, error: err?.message || String(err) }, { toErrorFile: true });
      this.sendJson(res, 500, { error: "Internal MCP transport error" });
    }
  }

  handleUnexpectedError(res, err) {
    this.ctx.recordAudit("http_unhandled", err?.message || String(err), { ok: false });
    this.ctx.pilotLogger.logJson("ERROR", "http", { event: "http_unhandled", error: err?.message || String(err) }, { toErrorFile: true });
    this.sendJson(res, 500, { error: "Internal server error" });
  }

  async cleanupBridges() {
    await terminals.closeAll();
    try { this.ctx.detachDesktopBridge?.(); } catch {}
    try { this.ctx.detachBrowserBridge?.(); } catch {}
  }

  bindProcessSignals() {
    this.server.on("error", (err) => {
      const detail = `HTTP listen failure (${err?.code || "UNKNOWN"}): ${err?.message || err}`;
      console.error(`[gemini-pilot-hub] ${detail}`);
      this.ctx.pilotLogger.logEvent("ERROR", "http", detail);
      try { this.ctx.recordAudit("http_server_error", { code: err?.code, message: err?.message }); } catch {}
      process.exit(1);
    });

    process.on("uncaughtException", (err) => {
      const stack = err?.stack || String(err);
      console.error("[gemini-pilot-hub] Uncaught exception:", stack);
      this.ctx.pilotLogger.logEvent("ERROR", "fatal", `Uncaught exception: ${stack}`);
      try { this.ctx.recordAudit("uncaught_exception", err?.message || String(err)); } catch {}
      if (this.exiting) return;
      this.exiting = true;
      void this.cleanupBridges().finally(() => process.exit(1));
    });

    process.on("unhandledRejection", (reason) => {
      const text = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
      console.error("[gemini-pilot-hub] Unhandled rejection:", text);
      this.ctx.pilotLogger.logEvent("ERROR", "fatal", `Unhandled rejection: ${text.slice(0, 800)}`);
      try { this.ctx.recordAudit("unhandled_rejection", text.slice(0, 500)); } catch {}
    });

    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => {
        void this.cleanupBridges().finally(() => process.exit(0));
      });
    }
  }

  boot() {
    this.bindProcessSignals();
    if (this.ctx.IS_STDIO_MODE) {
      const server = buildToolServer(this.ctx, { principal: "stdio" });
      const transport = new StdioServerTransport();
      // stdio 宿主关闭输入流时一并回收持久进程。
      process.stdin.once("end", () => void this.cleanupBridges());
      server.connect(transport).then(() => {
        console.error(`[gemini-pilot-hub] Stdio transport ready (v${this.ctx.APP_VERSION}, ${process.platform})`);
      }).catch((err) => {
        console.error("[gemini-pilot-hub] Stdio transport failed:", err?.stack || err);
        process.exit(1);
      });
      return;
    }

    const cfg = this.ctx.getConfig();
    const bindHost = cfg.host || "127.0.0.1";
    const bindPort = cfg.port || 28790;
    this.server.listen(bindPort, bindHost, () => {
      const mode = this.currentAuthMode(cfg);
      if (mode === "oauth2") {
        console.log(`[gemini-pilot-hub] HTTP MCP ready: http://${bindHost}:${bindPort}/mcp (OAuth 2.1 + PIN)`);
        console.log(`[gemini-pilot-hub] OAuth 2.1 One-Time PIN: ${this.ctx.oauth2.getPin()}`);
        console.log(`[gemini-pilot-hub] Cross-platform quota panel: http://${bindHost}:${bindPort}/quota-panel (OAuth Bearer required)`);
      } else {
        console.log(`[gemini-pilot-hub] HTTP MCP ready: http://${bindHost}:${bindPort}${this.maskPath(cfg.secretPath)} (SecretPath)`);
        if (cfg.quotaPanelEnabled !== false) {
          console.log(`[gemini-pilot-hub] Cross-platform quota panel: http://${bindHost}:${bindPort}${this.maskPath(cfg.secretPath)}/quota`);
        }
      }
      console.log(`[gemini-pilot-hub] Health endpoint: http://${bindHost}:${bindPort}/health`);
    });
  }
}

export function startHttpEntry() {
  const ctx = getAppContext();
  if (process.argv.includes("--oauth-pin")) {
    console.log(`[gemini-pilot-hub] OAuth 2.1 one-time approval PIN: ${ctx.oauth2.getPin()}`);
    process.exit(0);
  }
  const gateway = new PilotHttpGateway(ctx);
  gateway.boot();
}
