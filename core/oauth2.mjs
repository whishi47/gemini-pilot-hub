// Gemini Pilot Hub - OAuth 2.1 授权网关。
// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_REDIRECT_HOSTS = Object.freeze([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
  "vertexaisearch.cloud.google.com",
  "chatgpt.com",
  "chat.openai.com",
  "platform.openai.com",
  "claude.ai",
  "console.anthropic.com",
  "127.0.0.1",
  "localhost"
]);

const PIN_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PIN_FAILURE_LIMIT = 5;
const PIN_LOCK_MS = 5 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_ACCESS_TTL = 30 * 24 * 3600;
const DEFAULT_REFRESH_TTL = 90 * 24 * 3600;

function digest(value, encoding = "hex") {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest(encoding);
}

function pinChallenge(pin, salt) {
  return crypto.scryptSync(pin, salt, 32).toString("hex");
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ""));
  const b = Buffer.from(String(right ?? ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[ch]);
}

function cleanPin(value) {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function formatPin(raw) {
  return [raw.slice(0, 4), raw.slice(4, 8), raw.slice(8, 12)].filter(Boolean).join("-");
}

function freshPin() {
  const bytes = crypto.randomBytes(12);
  let output = "";
  for (const byte of bytes) output += PIN_CHARS[byte % PIN_CHARS.length];
  return formatPin(output);
}

function urlToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function isLoopbackHost(host) {
  return /^(127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(host);
}

function writeJson(res, status, payload, extra = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(JSON.stringify(payload));
}

async function readBody(req, limit = 32 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  if (String(req.headers["content-type"] || "").includes("application/json")) {
    return JSON.parse(raw);
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

class OAuthStateStore {
  constructor(statePath) {
    this.statePath = statePath;
    this.data = this.#load();
  }

  #load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      return {
        clients: parsed?.clients && typeof parsed.clients === "object" ? parsed.clients : {},
        tokens: parsed?.tokens && typeof parsed.tokens === "object" ? parsed.tokens : {},
        pin: parsed?.pin && typeof parsed.pin === "object" ? parsed.pin : null
      };
    } catch {
      return { clients: {}, tokens: {}, pin: null };
    }
  }

  savePin(pinRecord) {
    this.data.pin = pinRecord;
    this.persist();
  }

  persist() {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    const temp = `${this.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, this.statePath);
    if (process.platform !== "win32") {
      try { fs.chmodSync(this.statePath, 0o600); } catch {}
    }
  }

  registerClient(record) {
    this.data.clients[record.client_id] = record;
    this.persist();
  }

  client(clientId) {
    return this.data.clients[String(clientId || "")] || null;
  }

  issueToken(hash, record) {
    this.data.tokens[hash] = record;
    this.persist();
  }

  token(hash) {
    return this.data.tokens[String(hash || "")] || null;
  }

  findByRefreshHash(refreshHash) {
    const target = String(refreshHash || "");
    if (!target) return null;
    for (const [accessHash, record] of Object.entries(this.data.tokens)) {
      if (record && record.refreshHash && safeEqual(record.refreshHash, target)) {
        return { accessHash, record };
      }
    }
    return null;
  }

  dropToken(hash) {
    if (delete this.data.tokens[hash]) this.persist();
  }

  dropClientTokens(clientId) {
    let changed = false;
    for (const [hash, record] of Object.entries(this.data.tokens)) {
      if (record.client_id === clientId) {
        delete this.data.tokens[hash];
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  prune() {
    const now = Date.now();
    let changed = false;
    for (const [hash, record] of Object.entries(this.data.tokens)) {
      const stale = (record.superseded && record.expiresAt <= now) ||
        (record.refreshExpiresAt && record.refreshExpiresAt <= now && record.expiresAt <= now);
      if (stale) {
        delete this.data.tokens[hash];
        changed = true;
      }
    }
    if (changed) this.persist();
  }
}

class PinChallengeService {
  constructor(store = null) {
    this.store = store;
    this.plain = "";
    this.salt = "";
    this.hash = "";
    this.createdAt = 0;
    this.failures = 0;
    this.lockedUntil = 0;
    const saved = store?.data?.pin;
    if (saved && typeof saved.plain === "string" && saved.plain && saved.salt && saved.hash) {
      this.plain = saved.plain;
      this.salt = saved.salt;
      this.hash = saved.hash;
      this.createdAt = Number(saved.createdAt) || Date.now();
    } else {
      this.rotate();
    }
  }

  rotate() {
    this.plain = freshPin();
    this.salt = crypto.randomBytes(16).toString("hex");
    this.hash = pinChallenge(cleanPin(this.plain), this.salt);
    this.createdAt = Date.now();
    this.failures = 0;
    this.lockedUntil = 0;
    this.store?.savePin({
      plain: this.plain,
      salt: this.salt,
      hash: this.hash,
      createdAt: this.createdAt
    });
    return this.plain;
  }

  get value() {
    return this.plain;
  }

  get remainingLockMs() {
    return Math.max(0, this.lockedUntil - Date.now());
  }

  verify(candidate) {
    if (this.remainingLockMs > 0) return false;
    const ok = safeEqual(this.hash, pinChallenge(cleanPin(candidate), this.salt));
    if (ok) {
      this.failures = 0;
      return true;
    }
    this.failures += 1;
    if (this.failures >= PIN_FAILURE_LIMIT) this.lockedUntil = Date.now() + PIN_LOCK_MS;
    return false;
  }

  status() {
    return {
      generatedAt: new Date(this.createdAt).toISOString(),
      locked: this.remainingLockMs > 0,
      lockedUntil: this.lockedUntil ? new Date(this.lockedUntil).toISOString() : null
    };
  }
}

class OAuthGateway {
  constructor({ dataDir, getConfig, onAudit }) {
    this.store = new OAuthStateStore(path.join(dataDir, "oauth-state.json"));
    this.pin = new PinChallengeService(this.store);
    this.getConfig = typeof getConfig === "function" ? getConfig : () => ({});
    this.onAudit = typeof onAudit === "function" ? onAudit : () => {};
    this.codes = new Map();
    this.forms = new Map();
  }

  #cfg() {
    return this.getConfig() || {};
  }

  #audit(event, detail = {}) {
    this.onAudit(event, detail);
  }

  #pruneEphemeral() {
    const now = Date.now();
    for (const [code, record] of this.codes) {
      if (record.expiresAt <= now) this.codes.delete(code);
    }
    for (const [token, expiresAt] of this.forms) {
      if (expiresAt <= now) this.forms.delete(token);
    }
    this.store.prune();
  }

  #allowedHosts() {
    const configured = this.#cfg().oauthAllowedRedirectHosts;
    const extra = Array.isArray(configured) ? configured : [];
    return new Set([...DEFAULT_REDIRECT_HOSTS, ...extra.map((host) => String(host).trim().toLowerCase())]);
  }

  #publicHosts() {
    const configured = this.#cfg().oauthAllowedPublicHosts;
    return new Set(Array.isArray(configured) ? configured.map((h) => String(h).trim().toLowerCase()) : []);
  }

  #origin(req) {
    const cfg = this.#cfg();
    const directHost = String(req.headers.host || "").split(",")[0].trim();
    const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    const localDirect = !forwarded && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(directHost);
    if (cfg.publicDomain && !localDirect) return `https://${String(cfg.publicDomain).trim()}`;
    const candidate = forwarded || directHost;
    const hostname = candidate.replace(/:\d+$/, "");
    const trusted = isLoopbackHost(hostname) || hostname.endsWith(".ts.net") ||
      hostname.endsWith(".trycloudflare.com") || this.#publicHosts().has(hostname) ||
      (cfg.publicDomain && hostname === String(cfg.publicDomain).trim().toLowerCase());
    if (candidate && trusted) {
      const scheme = isLoopbackHost(hostname) ? "http" : (forwardedProto === "http" ? "http" : "https");
      return `${scheme}://${candidate}`;
    }
    return cfg.publicDomain ? `https://${String(cfg.publicDomain).trim()}` : `http://127.0.0.1:${cfg.port || 28790}`;
  }

  #redirectUris(client) {
    return Array.isArray(client?.redirect_uris) ? client.redirect_uris : [];
  }

  #validRedirect(clientId, redirectUri) {
    const client = this.store.client(clientId);
    if (!client) return false;
    const raw = String(redirectUri || "");
    return this.#redirectUris(client).includes(raw);
  }

  #renderApproval({ clientName, clientId, redirectHost, scope, state, csrfToken, formAction, errorMsg = "", hiddenFields = {} }) {
    const hidden = Object.entries(hiddenFields)
      .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
      .join("\n      ");
    const lockNotice = this.pin.remainingLockMs > 0
      ? `<p class="err">尝试次数过多，请在 ${Math.ceil(this.pin.remainingLockMs / 1000)} 秒后重试。</p>`
      : "";
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gemini Pilot Hub · 连接授权</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; background: radial-gradient(circle at 20% 0%, #123047, #080f1c 60%); color: #e6f0f5; font-family: system-ui, "Segoe UI", sans-serif; }
  .card { width: 100%; max-width: 470px; padding: 30px; border: 1px solid #2a5566; border-radius: 22px; background: rgba(15,32,48,.94); box-shadow: 0 24px 60px rgba(0,0,0,.5); }
  .badge { display: inline-block; padding: 5px 12px; border: 1px solid rgba(45,212,191,.35); border-radius: 999px; background: rgba(45,212,191,.12); color: #7ae7d0; font-size: 12px; font-weight: 700; }
  h1 { margin: 14px 0 8px; font-size: 22px; }
  p { color: #a9beca; line-height: 1.6; }
  .meta { margin: 18px 0; padding: 13px 16px; border: 1px solid #234454; border-radius: 14px; background: #0a1a28; font-size: 13px; }
  .meta div { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; }
  .meta span:last-child { color: #e9f7fb; font-family: ui-monospace, monospace; word-break: break-all; text-align: right; }
  input[type=text] { width: 100%; box-sizing: border-box; padding: 13px 15px; border: 1px solid #315867; border-radius: 12px; outline: none; background: #07131f; color: #f2fbff; font: 18px ui-monospace, monospace; letter-spacing: 2px; }
  input[type=text]:focus { border-color: #4fd1c5; box-shadow: 0 0 0 3px rgba(79,209,197,.18); }
  button { flex: 1; padding: 12px 14px; border-radius: 12px; border: 0; font-size: 14px; font-weight: 700; cursor: pointer; }
  .deny { background: #142b3a; color: #b8ced9; border: 1px solid #35576a; }
  .approve { background: #2dd4bf; color: #06231f; }
  .err { padding: 10px 12px; border: 1px solid rgba(248,113,113,.42); border-radius: 10px; background: rgba(248,113,113,.14); color: #ffc9c9; }
  .actions { display: flex; gap: 10px; margin-top: 20px; }
  .hint { margin-top: 16px; font-size: 12px; color: #7f98a6; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">OAuth 2.1 · 本机所有者授权</div>
    <h1>确认 MCP 连接</h1>
    <p>外部 AI 客户端 <strong>${escapeHtml(clientName || clientId)}</strong> 请求访问本机 Gemini Pilot Hub。请输入终端打印的一次性 PIN（<code>--oauth-pin</code>）。</p>
    ${errorMsg ? `<p class="err">${escapeHtml(errorMsg)}</p>` : ""}
    ${lockNotice}
    <div class="meta">
      <div><span>客户端</span><span>${escapeHtml(clientId)}</span></div>
      <div><span>回调主机</span><span>${escapeHtml(redirectHost)}</span></div>
      <div><span>权限范围</span><span>${escapeHtml(scope || "mcp:tools")}</span></div>
    </div>
    <form method="POST" action="${escapeHtml(formAction)}">
      ${hidden}
      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
      <label for="pin">一次性 PIN（XXXX-XXXX-XXXX）</label>
      <input id="pin" name="pin" type="text" autocomplete="off" spellcheck="false" placeholder="ABCD-EFGH-2345" autofocus>
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">拒绝</button>
        <button class="approve" type="submit" name="decision" value="approve">批准连接</button>
      </div>
    </form>
    <p class="hint">批准后 PIN 会立即轮换。可用 <code>node core/mcp-server.mjs --oauth-pin</code> 查看当前 PIN。</p>
  </div>
</body>
</html>`;
  }

  #metadata(origin) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      scopes_supported: ["mcp:tools"]
    };
  }

  #redirectWithCode(redirectUri, code, state) {
    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", state);
    return target.toString();
  }

  async #register(req, res, origin) {
    const body = await readBody(req);
    const redirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (!redirects.length) {
      writeJson(res, 400, { error: "invalid_client_metadata", error_description: "redirect_uris is required" });
      return true;
    }
    for (const raw of redirects) {
      let uri;
      try { uri = new URL(String(raw)); } catch {
        writeJson(res, 400, { error: "invalid_redirect_uri" });
        return true;
      }
      const host = uri.hostname.toLowerCase();
      const secure = uri.protocol === "https:" || (uri.protocol === "http:" && isLoopbackHost(host));
      if (!secure || (!isLoopbackHost(host) && !this.#allowedHosts().has(host))) {
        writeJson(res, 400, { error: "invalid_redirect_uri" });
        return true;
      }
    }
    const clients = Object.keys(this.store.data.clients).length;
    if (clients >= 100) {
      writeJson(res, 429, { error: "invalid_client_metadata", error_description: "client registry is full" });
      return true;
    }
    const clientId = urlToken(16);
    const clientSecret = urlToken(32);
    const record = {
      client_id: clientId,
      client_secret: clientSecret,
      client_name: String(body.client_name || "MCP Client").slice(0, 200),
      redirect_uris: redirects.map(String),
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: body.token_endpoint_auth_method === "client_secret_post" ? "client_secret_post" : "none",
      client_id_issued_at: Math.floor(Date.now() / 1000),
      origin
    };
    this.store.registerClient(record);
    this.#audit("oauth_client_registered", { client_id: clientId });
    writeJson(res, 201, {
      ...record,
      client_secret_expires_at: 0,
      registration_access_token: null
    });
    return true;
  }

  async #authorizeGet(req, res, url, origin) {
    const q = url.searchParams;
    const clientId = q.get("client_id") || "";
    const redirectUri = q.get("redirect_uri") || "";
    const client = this.store.client(clientId);
    if (!client || !this.#validRedirect(clientId, redirectUri)) {
      writeJson(res, 400, { error: "invalid_request", error_description: "invalid client_id or redirect_uri" });
      return true;
    }
    if (q.get("response_type") !== "code") {
      writeJson(res, 400, { error: "unsupported_response_type" });
      return true;
    }
    const challenge = q.get("code_challenge") || "";
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge) || q.get("code_challenge_method") !== "S256") {
      writeJson(res, 400, { error: "invalid_request", error_description: "S256 PKCE challenge required" });
      return true;
    }
    const csrf = urlToken(24);
    const expiresAt = Date.now() + CODE_TTL_MS;
    this.forms.set(csrf, expiresAt);
    const hidden = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: q.get("scope") || "mcp:tools",
      state: q.get("state") || "",
      resource: q.get("resource") || ""
    };
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(this.#renderApproval({
      clientName: client.client_name,
      clientId,
      redirectHost: new URL(redirectUri).host,
      scope: hidden.scope,
      state: hidden.state,
      csrfToken: csrf,
      formAction: "/oauth/authorize",
      hiddenFields: hidden
    }));
    return true;
  }

  async #authorizePost(req, res, url, origin) {
    const body = await readBody(req);
    const csrf = String(body._csrf || "");
    const expiresAt = this.forms.get(csrf);
    if (!expiresAt || expiresAt <= Date.now()) {
      writeJson(res, 400, { error: "invalid_request", error_description: "expired approval form" });
      return true;
    }
    this.forms.delete(csrf);
    const redirectUri = String(body.redirect_uri || "");
    if (body.decision !== "approve" || !this.#validRedirect(body.client_id, redirectUri)) {
      writeJson(res, 403, { error: "access_denied" });
      return true;
    }
    if (!this.pin.verify(body.pin)) {
      this.#audit("oauth_pin_rejected", { client_id: body.client_id });
      const hidden = {};
      for (const key of ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "scope", "state", "resource"]) {
        if (body[key] !== undefined) hidden[key] = body[key];
      }
      const newCsrf = urlToken(24);
      this.forms.set(newCsrf, Date.now() + CODE_TTL_MS);
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(this.#renderApproval({
        clientName: this.store.client(body.client_id)?.client_name || body.client_id,
        clientId: body.client_id,
        redirectHost: new URL(redirectUri).host,
        scope: body.scope,
        state: body.state,
        csrfToken: newCsrf,
        formAction: "/oauth/authorize",
        errorMsg: "PIN 无效，请核对终端输出后重试。",
        hiddenFields: hidden
      }));
      return true;
    }
    const code = urlToken(24);
    this.codes.set(code, {
      client_id: body.client_id,
      redirect_uri: redirectUri,
      code_challenge: body.code_challenge,
      scope: body.scope || "mcp:tools",
      expiresAt: Date.now() + CODE_TTL_MS,
      used: false
    });
    this.pin.rotate();
    this.#audit("oauth_approved", { client_id: body.client_id });
    const location = this.#redirectWithCode(redirectUri, code, body.state || "");
    res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
    res.end();
    return true;
  }

  #ttl(cfg, key, fallback) {
    const value = Number(cfg?.[key]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  #newAccessToken(client, scope, accessTtl, refreshTtl, refreshHash) {
    const token = urlToken(32);
    this.store.issueToken(digest(token), {
      grantId: urlToken(16),
      client_id: client.client_id,
      client_name: client.client_name,
      scope,
      expiresAt: Date.now() + accessTtl * 1000,
      refreshHash: refreshHash || null,
      refreshExpiresAt: refreshHash ? Date.now() + refreshTtl * 1000 : null,
      lastUsedAt: null,
      superseded: false
    });
    return token;
  }

  async #token(req, res) {
    const body = await readBody(req);
    const cfg = this.#cfg();
    const accessTtl = this.#ttl(cfg, "oauthAccessTtlSec", DEFAULT_ACCESS_TTL);
    const refreshTtl = this.#ttl(cfg, "oauthRefreshTtlSec", DEFAULT_REFRESH_TTL);
    const rotateRefresh = Boolean(cfg.oauthRotateRefreshTokens);

    if (body.grant_type === "authorization_code") {
      const code = String(body.code || "");
      const record = this.codes.get(code);
      if (!record || record.used || record.expiresAt <= Date.now()) {
        writeJson(res, 400, { error: "invalid_grant" });
        return true;
      }
      if (!this.#validRedirect(body.client_id, record.redirect_uri) || body.redirect_uri !== record.redirect_uri) {
        writeJson(res, 400, { error: "invalid_grant" });
        return true;
      }
      const verifier = String(body.code_verifier || "");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || digest(verifier, "base64url") !== record.code_challenge) {
        writeJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
        return true;
      }
      record.used = true;
      this.codes.delete(code);
      const client = this.store.client(body.client_id);
      const refreshToken = urlToken(32);
      const access = this.#newAccessToken(client, record.scope, accessTtl, refreshTtl, digest(refreshToken));
      this.#audit("oauth_token_issued", { client_id: body.client_id });
      writeJson(res, 200, {
        access_token: access,
        token_type: "Bearer",
        expires_in: accessTtl,
        refresh_token: refreshToken,
        scope: record.scope
      });
      return true;
    }

    if (body.grant_type === "refresh_token") {
      const rawRefresh = String(body.refresh_token || "").trim();
      if (!rawRefresh) {
        writeJson(res, 400, { error: "invalid_grant" });
        return true;
      }
      const oldRefreshHash = digest(rawRefresh);
      const found = this.store.findByRefreshHash(oldRefreshHash);
      const old = found?.record || null;
      if (!old || (old.refreshExpiresAt && old.refreshExpiresAt <= Date.now())) {
        writeJson(res, 400, { error: "invalid_grant" });
        return true;
      }
      if (body.client_id && String(body.client_id) !== old.client_id) {
        writeJson(res, 400, { error: "invalid_grant" });
        return true;
      }
      const client = this.store.client(old.client_id);
      if (!client) {
        writeJson(res, 400, { error: "invalid_grant" });
        return true;
      }
      const nextRefresh = rotateRefresh ? urlToken(32) : rawRefresh;
      const nextRefreshHash = rotateRefresh ? digest(nextRefresh) : oldRefreshHash;
      old.grantId ??= urlToken(16);
      old.superseded = true;
      old.refreshHash = null;
      old.expiresAt = Math.min(old.expiresAt || Date.now(), Date.now() + 5 * 60 * 1000);
      const access = urlToken(32);
      this.store.issueToken(digest(access), {
        grantId: old.grantId,
        client_id: old.client_id,
        client_name: old.client_name,
        scope: old.scope,
        expiresAt: Date.now() + accessTtl * 1000,
        refreshHash: nextRefreshHash,
        refreshExpiresAt: Date.now() + refreshTtl * 1000,
        lastUsedAt: null,
        superseded: false
      });
      this.#audit("oauth_token_refreshed", { client_id: old.client_id });
      writeJson(res, 200, {
        access_token: access,
        token_type: "Bearer",
        expires_in: accessTtl,
        refresh_token: nextRefresh,
        scope: old.scope
      });
      return true;
    }

    writeJson(res, 400, { error: "unsupported_grant_type" });
    return true;
  }

  verifyBearerToken(header) {
    const match = String(header || "").match(/^Bearer\s+(.+)$/i);
    if (!match) return { ok: false };
    const hash = digest(match[1].trim());
    const record = this.store.token(hash);
    if (!record) return { ok: false };
    if (record.expiresAt <= Date.now()) return { ok: false, expired: true };
    record.lastUsedAt = new Date().toISOString();
    return { ok: true, client_id: record.client_id, client_name: record.client_name, scope: record.scope };
  }

  revokeAllTokens() {
    const count = Object.keys(this.store.data.tokens).length;
    this.store.data.tokens = {};
    this.store.persist();
    this.#audit("oauth_tokens_revoked", { count });
    return count;
  }

  /** 按授权链撤销，刷新前仍处于宽限期的访问令牌也立即失效。 */
  revokeTokenByHash(hash) {
    const record = this.store.token(hash);
    if (!record) { return false; }
    for (const [key, item] of Object.entries(this.store.data.tokens)) {
      // 老版本未分配授权标识时只撤销精确命中的记录。
      if (key === hash || (record.grantId && item.grantId === record.grantId)) {
        delete this.store.data.tokens[key];
      }
    }
    this.store.persist();
    this.#audit("oauth_grant_revoked", { client_id: record.client_id });
    return true;
  }

  getStatus() {
    const cfg = this.#cfg();
    return {
      authMode: "oauth2",
      pin: this.pin.status(),
      clients: Object.keys(this.store.data.clients).length,
      tokens: Object.keys(this.store.data.tokens).length,
      accessTtlSec: this.#ttl(cfg, "oauthAccessTtlSec", DEFAULT_ACCESS_TTL),
      refreshTtlSec: this.#ttl(cfg, "oauthRefreshTtlSec", DEFAULT_REFRESH_TTL)
    };
  }

  sendWwwAuthenticate401(res, message = "Authentication required") {
    const cfg = this.#cfg();
    const realm = cfg.publicDomain ? `https://${cfg.publicDomain}` : `http://127.0.0.1:${cfg.port || 28790}`;
    const resourceMetadata = `${realm}/.well-known/oauth-protected-resource/mcp`;
    res.writeHead(401, {
      "WWW-Authenticate": `Bearer realm="${realm}", resource_metadata="${resourceMetadata}", error="invalid_token", error_description="${String(message).replace(/"/g, "")}"`,
      "Content-Type": "application/json"
    });
    res.end(JSON.stringify({ error: "invalid_token", error_description: message }));
  }

  async handleOAuthHttp(req, res, url) {
    this.#pruneEphemeral();
    const pathname = url.pathname;
    const origin = this.#origin(req);

    if ((pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") && req.method === "GET") {
      writeJson(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ["mcp:tools"],
        bearer_methods_supported: ["header"]
      });
      return true;
    }
    if ((pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration") && req.method === "GET") {
      writeJson(res, 200, this.#metadata(origin));
      return true;
    }
    if (pathname === "/oauth/register" && req.method === "POST") return this.#register(req, res, origin);
    if (pathname === "/oauth/authorize" && req.method === "GET") return this.#authorizeGet(req, res, url, origin);
    if (pathname === "/oauth/authorize" && req.method === "POST") return this.#authorizePost(req, res, url, origin);
    // 访问与刷新令牌均可撤销，不对调用方暴露令牌是否存在。
    if (pathname === "/oauth/revoke" && req.method === "POST") {
      const body = await readBody(req);
      const hash = digest(String(body.token || ""));
      const key = this.store.findByRefreshHash(hash)?.accessHash || hash;
      const record = this.store.token(key);
      if (record && (!body.client_id || body.client_id === record.client_id)) {
        this.revokeTokenByHash(key);
      }
      writeJson(res, 200, {});
      return true;
    }
    if (pathname === "/oauth/token" && req.method === "POST") return this.#token(req, res);
    return false;
  }
}

export function startOAuthGate({ dataDir, getConfig, onAudit = () => {} } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const gateway = new OAuthGateway({ dataDir, getConfig, onAudit });
  return {
    statePath: gateway.store.statePath,
    getPin: () => gateway.pin.value,
    rotatePin: () => gateway.pin.rotate(),
    verifyBearerToken: (header) => gateway.verifyBearerToken(header),
    revokeAllTokens: () => gateway.revokeAllTokens(),
    revokeTokenByHash: (hash) => gateway.revokeTokenByHash(hash),
    getStatus: () => gateway.getStatus(),
    sendWwwAuthenticate401: (...args) => {
      const res = args.length >= 2 ? args[1] : args[0];
      const message = typeof args[args.length - 1] === "string" ? args[args.length - 1] : "Authentication required";
      return gateway.sendWwwAuthenticate401(res, message);
    },
    handleOAuthHttp: (req, res, url) => gateway.handleOAuthHttp(req, res, url)
  };
}
