// Gemini Pilot Hub - 公网隧道管理模块（Tailscale Funnel / Cloudflare Named & Quick）
// SPDX-License-Identifier: AGPL-3.0-only
import { spawn, spawnSync } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";

const DNS_WAIT_LIMIT_MS = 30_000;
const DNS_RETRY_MS = 2_000;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;
const STABLE_WINDOW_MS = 60_000;

const TS_ORIGIN_RE = new RegExp("https://[a-z0-9.-]+\\.ts" + "\\.net", "i");
const CF_QUICK_RE = new RegExp("https://[a-z0-9-]+\\.try" + "cloudflare\\.com", "i");
const CF_DNS_PROBE_HOST = ["region1", "v2", "argotunnel", "com"].join(".");

export function selectTunnelStrategy(argv, cfg, namedConfigPath) {
  const flags = argv.slice(2);
  if (flags.includes("--local") || flags.includes("--no-tunnel")) return "none";
  if (flags.includes("--tailscale") || flags.includes("--funnel")) return "tailscale-funnel";
  if (flags.includes("--quick")) return "cloudflare-quick";
  if (flags.includes("--named")) return "cloudflare-named";

  const explicit = flags.find((item) => item.startsWith("--tunnel="));
  if (explicit) {
    const raw = explicit.slice("--tunnel=".length).trim().toLowerCase();
    const aliasMap = {
      tailscale: "tailscale-funnel",
      funnel: "tailscale-funnel",
      quick: "cloudflare-quick",
      named: "cloudflare-named",
      none: "none",
      local: "none"
    };
    return aliasMap[raw] || raw;
  }

  if (cfg.tunnelMode) return String(cfg.tunnelMode).trim().toLowerCase();
  return fs.existsSync(namedConfigPath) ? "cloudflare-named" : "cloudflare-quick";
}

export function obfuscateSecretPath(secretPath) {
  if (!secretPath || secretPath.length <= 10) return "/***";
  return `${secretPath.slice(0, 9)}****`;
}

export class TunnelController {
  constructor(opts) {
    this.mode = opts.mode;
    this.cfg = opts.cfg;
    this.port = opts.port;
    this.rootDir = opts.rootDir;
    this.dataDir = opts.dataDir;
    this.localAppData = opts.localAppData;
    this.tunnelCfgPath = opts.tunnelCfgPath;
    this.publicUrlFile = opts.publicUrlFile;
    this.publicQuotaUrlFile = opts.publicQuotaUrlFile;
    this.logger = opts.logger;
    this.isWin = process.platform === "win32";
    this.isMac = process.platform === "darwin";

    this.cfExecutable = this.locateCloudflared();
    this.tsExecutable = this.locateTailscale();

    this.child = null;
    this.restartTimer = null;
    this.stableTimer = null;
    this.backoffMs = BASE_BACKOFF_MS;
    this.stopped = false;
  }

  writePublicEndpoints(origin) {
    const base = String(origin || "").replace(/\/$/, "");
    if (!base || /YOUR_DOMAIN/i.test(base)) return;
    const oauthEnabled = String(this.cfg.authMode || "").trim().toLowerCase() === "oauth2";
    const mcpEndpoint = oauthEnabled ? `${base}/mcp` : `${base}${this.cfg.secretPath}`;
    const quotaEndpoint = oauthEnabled ? `${base}/quota-panel` : `${base}${this.cfg.secretPath}/quota`;
    try { fs.writeFileSync(this.publicUrlFile, mcpEndpoint, "utf8"); } catch {}
    try { fs.writeFileSync(this.publicQuotaUrlFile, quotaEndpoint, "utf8"); } catch {}
  }

  locateCloudflared() {
    const paths = this.isWin
      ? [path.join(this.dataDir, "bin", "cloudflared.exe"), path.join(this.rootDir, "bin", "cloudflared.exe")]
      : [
          path.join(this.dataDir, "bin", "cloudflared"),
          path.join(this.rootDir, "bin", "cloudflared"),
          "/opt/homebrew/bin/cloudflared",
          "/usr/local/bin/cloudflared"
        ];
    return paths.find((p) => fs.existsSync(p)) || "cloudflared";
  }

  locateTailscale() {
    const paths = this.isWin
      ? ["C:\\Program Files\\Tailscale\\tailscale.exe", path.join(this.localAppData, "Tailscale", "tailscale.exe")]
      : this.isMac
        ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
        : ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
    return paths.find((p) => fs.existsSync(p)) || "tailscale";
  }

  buildCloudflareEnv() {
    const nextEnv = { ...process.env };
    const proxyUrl = String(this.cfg?.tunnelProxy || "").trim();
    if (proxyUrl) {
      nextEnv.HTTP_PROXY = proxyUrl;
      nextEnv.HTTPS_PROXY = proxyUrl;
      nextEnv.http_proxy = proxyUrl;
      nextEnv.https_proxy = proxyUrl;
      nextEnv.NO_PROXY = "127.0.0.1,localhost,::1";
      return nextEnv;
    }
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      delete nextEnv[key];
    }
    nextEnv.NO_PROXY = "*";
    return nextEnv;
  }

  queryTailscaleHost() {
    try {
      const proc = spawnSync(this.tsExecutable, ["status", "--json"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000
      });
      if (proc.status !== 0 || !proc.stdout) return "";
      const info = JSON.parse(proc.stdout);
      return String(info?.Self?.DNSName || "").replace(/\.$/, "").trim();
    } catch {
      return "";
    }
  }

  async checkPublicHealth(origin) {
    try {
      const resp = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(8000) });
      if (resp.ok) {
        this.logger.info("pilot-daemon", `Public health probe ok: ${origin}/health (${resp.status})`);
      } else {
        this.logger.error("pilot-daemon", `Public health probe returned ${resp.status}: ${origin}/health`);
      }
    } catch (err) {
      this.logger.error("pilot-daemon", `Public health probe failed (${origin}/health): ${err?.message || err}`);
    }
  }

  waitForNetworkDns(targetHost = CF_DNS_PROBE_HOST) {
    return new Promise((resolve) => {
      const started = Date.now();
      let loggedWait = false;
      const attempt = () => {
        if (this.stopped) return resolve(false);
        dns.lookup(targetHost, (err) => {
          if (!err) {
            if (loggedWait) {
              const sec = Math.round((Date.now() - started) / 1000);
              this.logger.info("pilot-daemon", `DNS resolved (${targetHost}) in ${sec}s`);
            }
            return resolve(true);
          }
          if (Date.now() - started >= DNS_WAIT_LIMIT_MS) {
            this.logger.warn("pilot-daemon", `DNS timeout after ${DNS_WAIT_LIMIT_MS / 1000}s; continuing tunnel boot`);
            return resolve(false);
          }
          if (!loggedWait) {
            loggedWait = true;
            this.logger.warn("pilot-daemon", `Waiting for DNS readiness (${err.code || err.message})...`);
          }
          setTimeout(attempt, DNS_RETRY_MS);
        });
      };
      attempt();
    });
  }

  pipeProcessLogs(child, tag, onChunk) {
    const outPipe = this.logger.createStreamForwarder(tag, "INFO");
    const errPipe = this.logger.createStreamForwarder(tag, "INFO");
    child.stdout?.on("data", (chunk) => {
      outPipe.push(chunk);
      if (onChunk) onChunk(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      errPipe.push(chunk);
      if (onChunk) onChunk(chunk);
    });
    child.on("close", () => {
      outPipe.flush();
      errPipe.flush();
    });
  }

  scheduleBoot(delayMs = 1500) {
    if (this.stopped) return;
    this.restartTimer = setTimeout(async () => {
      this.restartTimer = null;
      if (this.mode.startsWith("cloudflare")) {
        await this.waitForNetworkDns();
      }
      this.start();
    }, delayMs);
  }

  scheduleReconnect(reason) {
    if (this.stopped || this.restartTimer || this.mode === "none") return;
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    const waitMs = this.backoffMs;
    this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
    this.logger.error("pilot-daemon", `Tunnel [${this.mode}] exited (${reason}); retrying in ${waitMs / 1000}s`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start();
    }, waitMs);
  }

  start() {
    if (this.stopped) return;
    if (this.mode === "none") {
      console.log(`[pilot-daemon] Tunnel disabled (mode=none). Local MCP port: 127.0.0.1:${this.port}`);
      return;
    }

    const child = this.mode === "tailscale-funnel"
      ? this.spawnTailscaleTunnel()
      : (this.mode === "cloudflare-named" && fs.existsSync(this.tunnelCfgPath)
          ? this.spawnNamedCloudflare()
          : this.spawnQuickCloudflare());

    this.child = child;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      this.backoffMs = BASE_BACKOFF_MS;
    }, STABLE_WINDOW_MS);

    child.on("error", (err) => {
      if (this.child === child) this.child = null;
      if (err?.code === "ENOENT") {
        const installHint = this.installSuggestion();
        console.error(`[pilot-daemon] Missing tunnel executable for "${this.mode}". Install: ${installHint}`);
        return;
      }
      this.scheduleReconnect(`error=${err.message}`);
    });

    child.on("exit", (code, sig) => {
      if (this.child === child) this.child = null;
      this.scheduleReconnect(`code=${code}, signal=${sig}`);
    });
  }

  installSuggestion() {
    if (this.mode === "tailscale-funnel") {
      if (this.isWin) return "winget install Tailscale.Tailscale";
      if (this.isMac) return "brew install --cask tailscale";
      return "curl -fsSL https://tailscale.com/install.sh | sh";
    }
    if (this.isWin) return "winget install Cloudflare.cloudflared";
    if (this.isMac) return "brew install cloudflared";
    return "install cloudflared";
  }

  spawnTailscaleTunnel() {
    const oauthEnabled = String(this.cfg.authMode || "").trim().toLowerCase() === "oauth2";
    const dnsHost = this.queryTailscaleHost();
    if (dnsHost) {
      const origin = `https://${dnsHost}`;
      this.writePublicEndpoints(origin);
      console.log(`[pilot-daemon] Starting Tailscale Funnel (${origin}) -> 127.0.0.1:${this.port}`);
      const shown = oauthEnabled ? `${origin}/mcp` : `${origin}${obfuscateSecretPath(this.cfg.secretPath)}`;
      console.log(`[READY] Tailscale MCP endpoint: ${shown}`);
      setTimeout(() => this.checkPublicHealth(origin).catch(() => {}), 3500).unref();
    } else {
      console.log(`[pilot-daemon] Starting Tailscale Funnel -> 127.0.0.1:${this.port}`);
    }

    const proc = spawn(this.tsExecutable, ["funnel", String(this.port)], {
      cwd: this.rootDir,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !this.isWin
    });

    let ring = "";
    let reportedOrigin = dnsHost ? `https://${dnsHost}` : "";
    const inspectOutput = (buf) => {
      const text = buf.toString("utf8");
      process.stdout.write(text);
      ring = (ring + text).slice(-4096);
      const hit = ring.match(TS_ORIGIN_RE);
      if (hit && hit[0] !== reportedOrigin) {
        reportedOrigin = hit[0];
        this.writePublicEndpoints(hit[0]);
        const shown = oauthEnabled ? `${hit[0]}/mcp` : `${hit[0]}${obfuscateSecretPath(this.cfg.secretPath)}`;
        console.log(`[READY] Tailscale MCP endpoint: ${shown}`);
        setTimeout(() => this.checkPublicHealth(hit[0]).catch(() => {}), 2500).unref();
      }
    };
    proc.stdout.on("data", inspectOutput);
    proc.stderr.on("data", inspectOutput);
    return proc;
  }

  spawnNamedCloudflare() {
    const protocol = this.cfg.tunnelProtocol || "http2";
    const name = this.cfg.tunnelName || "gemini-pilot";
    const domain = this.cfg.publicDomain || "YOUR_DOMAIN";
    fs.rmSync(this.publicUrlFile, { force: true });
    try { fs.rmSync(this.publicQuotaUrlFile, { force: true }); } catch {}
    this.writePublicEndpoints(`https://${domain}`);
    this.logger.info("pilot-daemon", `Starting Cloudflare Named Tunnel (${domain})...`);
    this.logger.info("pilot-daemon", `[READY] OAuth endpoint: https://${domain}/mcp`);
    this.logger.info("pilot-daemon", `[READY] Direct endpoint: https://${domain}${obfuscateSecretPath(this.cfg.secretPath)}`);

    const proc = spawn(
      this.cfExecutable,
      ["tunnel", "--config", this.tunnelCfgPath, "--protocol", protocol, "--no-autoupdate", "run", name],
      {
        cwd: this.rootDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: !this.isWin,
        env: this.buildCloudflareEnv()
      }
    );
    this.pipeProcessLogs(proc, "cloudflared");
    return proc;
  }

  spawnQuickCloudflare() {
    const protocol = this.cfg.tunnelProtocol || "http2";
    this.logger.info("pilot-daemon", "No tunnel-config.yml found; starting Cloudflare Quick Tunnel...");
    const proc = spawn(
      this.cfExecutable,
      ["tunnel", "--url", `http://127.0.0.1:${this.port}`, "--protocol", protocol, "--no-autoupdate"],
      {
        cwd: this.rootDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: !this.isWin,
        env: this.buildCloudflareEnv()
      }
    );

    let ring = "";
    let reported = "";
    this.pipeProcessLogs(proc, "cloudflared", (chunk) => {
      ring = (ring + chunk.toString("utf8")).slice(-4096);
      const hit = ring.match(CF_QUICK_RE);
      if (hit && hit[0] !== reported) {
        reported = hit[0];
        this.writePublicEndpoints(hit[0]);
        this.logger.info("pilot-daemon", `[READY] Quick OAuth endpoint: ${hit[0]}/mcp`);
        this.logger.info("pilot-daemon", `[READY] Quick direct endpoint: ${hit[0]}${obfuscateSecretPath(this.cfg.secretPath)} (saved to ${this.publicUrlFile}); quota panel URL saved to ${this.publicQuotaUrlFile}`);
      }
    });
    return proc;
  }

  stop(terminateFn) {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    terminateFn(this.child);
    this.child = null;
  }
}
