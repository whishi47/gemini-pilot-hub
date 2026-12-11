// Gemini Pilot Hub - 配置热重载、持久化与版本检查模块
// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizePressureLimits } from "../rate-guard.mjs";

export const REPO_SLUG = "mattan/gemini-pilot-hub";

export function buildDefaultConfig({ userHome, localAppData, isWin }) {
  const baseDir = userHome || process.cwd();
  return {
    host: "127.0.0.1",
    port: 28790,
    secretPath: `/mcp-${crypto.randomBytes(16).toString("hex")}`,
    bearerToken: crypto.randomBytes(24).toString("hex"),
    requireBearerHeader: false,
    authMode: "legacy",
    secretShield: true,
    sensitivePathGuard: true,
    readOnlyMode: false,
    disableShell: false,
    allowAllPaths: false,
    allowedRoots: [baseDir],
    defaultWorkspaceDir: baseDir,
    defaultCwd: baseDir,
    tunnelMode: "",
    publicDomain: "",
    tunnelName: "gemini-pilot",
    agyPath: isWin ? path.join(localAppData, "agy", "bin", "agy.exe") : "agy",
    agyStandardModel: "",
    agyHeavyModel: "",
    geminiCliPath: isWin ? "gemini.cmd" : "gemini",
    geminiCliAuthMode: "auto",
    geminiCliDefaultModel: "",
    agents: {},
    cuaDriverPath: isWin ? path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe") : "",
    chromeDevtoolsBrowserUrl: "auto",
    safeCleanupScript: "",
    disableUpdateCheck: false,
    maxOutputChars: 24000,
    loadGuard: normalizePressureLimits()
  };
}

export function semverDiff(left, right) {
  const parse = (ver) => String(ver || "").replace(/^v/i, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let idx = 0; idx < 3; idx += 1) {
    const delta = (a[idx] || 0) - (b[idx] || 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

export class ConfigManager {
  constructor({ configPath, userHome, localAppData, isWin, appVersion, pollIntervalMs = 2000 }) {
    this.configPath = configPath;
    this.userHome = userHome;
    this.localAppData = localAppData;
    this.isWin = isWin;
    this.appVersion = appVersion;
    this.pollIntervalMs = pollIntervalMs;

    this.lastMtime = 0;
    this.lastCheckedAt = 0;
    this.logger = null;

    this.data = this.bootstrap();
    this.data.loadGuard = normalizePressureLimits(this.data.loadGuard);
    this.snapshotMtime();

    this.updateInfo = {
      current: appVersion,
      latest: null,
      updateAvailable: false,
      releaseUrl: `https://github.com/${REPO_SLUG}/releases/latest`,
      checkedAt: null
    };
  }

  attachLogger(logger) {
    this.logger = logger;
  }

  readJsonDisk() {
    const raw = fs.readFileSync(this.configPath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  }

  bootstrap() {
    if (fs.existsSync(this.configPath)) {
      return this.readJsonDisk();
    }
    const created = buildDefaultConfig({
      userHome: this.userHome,
      localAppData: this.localAppData,
      isWin: this.isWin
    });
    fs.writeFileSync(this.configPath, JSON.stringify(created, null, 2), "utf8");
    return created;
  }

  snapshotMtime() {
    try {
      this.lastMtime = fs.statSync(this.configPath).mtimeMs;
    } catch {}
  }

  readFreshOrCurrent() {
    try {
      if (fs.existsSync(this.configPath)) return this.readJsonDisk();
    } catch {}
    return this.data;
  }

  syncIfModified() {
    const now = Date.now();
    if (now - this.lastCheckedAt < this.pollIntervalMs) return this.data;
    this.lastCheckedAt = now;

    try {
      const stat = fs.statSync(this.configPath);
      if (stat.mtimeMs === this.lastMtime) return this.data;
      const incoming = this.readJsonDisk();
      this.lastMtime = stat.mtimeMs;
      Object.assign(this.data, incoming);
      this.data.loadGuard = normalizePressureLimits(this.data.loadGuard);
      this.logger?.logEvent("INFO", "config", "Hot-reloaded config.json");
    } catch {}
    return this.data;
  }

  patchAndSave(patch = {}) {
    const disk = this.readFreshOrCurrent();
    const updated = { ...disk, ...patch };
    Object.assign(this.data, updated);
    this.data.loadGuard = normalizePressureLimits(this.data.loadGuard);

    const stagingPath = `${this.configPath}.tmp`;
    fs.writeFileSync(stagingPath, JSON.stringify(updated, null, 2), "utf8");
    fs.renameSync(stagingPath, this.configPath);
    this.snapshotMtime();
    return this.data;
  }

  async checkReleaseUpdates() {
    if (this.data.disableUpdateCheck) return this.updateInfo;
    try {
      const resp = await fetch(`https://api.github.com/repos/${REPO_SLUG}/releases/latest`, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `gemini-pilot-hub/${this.appVersion}`
        },
        signal: AbortSignal.timeout(8000)
      });
      if (!resp.ok) return this.updateInfo;
      const body = await resp.json();
      const tag = String(body.tag_name || "").replace(/^v/i, "").trim();
      if (!tag) return this.updateInfo;

      const hasNewer = semverDiff(tag, this.appVersion) > 0;
      this.updateInfo = {
        current: this.appVersion,
        latest: tag,
        updateAvailable: hasNewer,
        releaseUrl: body.html_url || this.updateInfo.releaseUrl,
        checkedAt: new Date().toISOString()
      };
      if (hasNewer) {
        console.error(`\n[update] v${tag} is available (current v${this.appVersion}): ${this.updateInfo.releaseUrl}\n`);
      }
    } catch {}
    return this.updateInfo;
  }
}
