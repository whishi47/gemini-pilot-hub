// Gemini Pilot Hub - 记忆与视觉引擎。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { PATCH_BACKUP_DIR, runCapturedCommand, formatDayStamp } from "./fs-ops.mjs";

class ProxyResolver {
  static async detect() {
    for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) {
      if (process.env[key]) return process.env[key];
    }
    if (process.platform !== "win32") return "";
    try {
      const script = "$p = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; if ($p.ProxyEnable -eq 1 -and $p.ProxyServer) { $p.ProxyServer }";
      const { stdout } = await runCapturedCommand("powershell.exe", ["-NoProfile", "-Command", script], { timeout: 5000 });
      const value = stdout.trim();
      if (!value) return "";
      if (/^(https?|socks[45]h?):\/\//i.test(value)) return value;
      if (!value.includes("=")) return `http://${value}`;
      const settings = Object.fromEntries(value.split(";").map((piece) => {
        const at = piece.indexOf("=");
        return at > 0 ? [piece.slice(0, at).trim().toLowerCase(), piece.slice(at + 1).trim()] : ["", ""];
      }).filter(([key]) => key));
      if (settings.https) return /^https?:\/\//i.test(settings.https) ? settings.https : `http://${settings.https}`;
      if (settings.http) return /^https?:\/\//i.test(settings.http) ? settings.http : `http://${settings.http}`;
      if (settings.socks) return /^socks/i.test(settings.socks) ? settings.socks : `socks5h://${settings.socks}`;
      const first = Object.values(settings)[0];
      return first ? `http://${first}` : "";
    } catch {
      return "";
    }
  }
}

class PowerShellEncoder {
  static encode(command, tmpDir, prefix) {
    const header = "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)\r\n$ProgressPreference = 'SilentlyContinue'\r\n";
    const script = header + command;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    if (encoded.length <= 28000) return { args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], cleanup() {} };
    const directory = tmpDir || os.tmpdir();
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.ps1`);
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(script, "utf8")]));
    return {
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file],
      cleanup() { try { fs.rmSync(file, { force: true }); } catch {} }
    };
  }
}

class VisualInputNormalizer {
  constructor(tmpDir, maxDimension, crop) {
    this.tmpDir = tmpDir;
    this.maxDimension = Math.max(256, maxDimension);
    this.crop = crop && Number.isFinite(crop.width) && Number.isFinite(crop.height) && crop.width > 0 && crop.height > 0 ? crop : null;
  }

  async prepare(inputPath) {
    fs.mkdirSync(this.tmpDir, { recursive: true });
    const output = path.join(this.tmpDir, `vis_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.jpg`);
    if (process.platform !== "win32") {
      if (process.platform === "darwin") {
        try {
          await runCapturedCommand("sips", ["-s", "format", "jpeg", "-Z", String(this.maxDimension), inputPath, "--out", output], { timeout: 15000 });
          return { jpegPath: output, origW: 0, origH: 0, sentW: 0, sentH: 0, cropApplied: null };
        } catch {}
      }
      fs.copyFileSync(inputPath, output);
      return { jpegPath: output, origW: 0, origH: 0, sentW: 0, sentH: 0, cropApplied: null };
    }
    return this.#prepareWindows(inputPath, output);
  }

  async #prepareWindows(inputPath, output) {
    const escape = (value) => String(value).replace(/'/g, "''");
    const crop = this.crop;
    const x = crop ? Math.max(0, Math.round(Number(crop.x) || 0)) : 0;
    const y = crop ? Math.max(0, Math.round(Number(crop.y) || 0)) : 0;
    const width = crop ? Math.max(1, Math.round(crop.width)) : 0;
    const height = crop ? Math.max(1, Math.round(crop.height)) : 0;
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Drawing",
      "$raw = $null; $src = $null; $dst = $null",
      "try {",
      `  $raw = [System.Drawing.Bitmap]::new('${escape(inputPath)}')`,
      "  $fw = $raw.Width; $fh = $raw.Height",
      crop
        ? `  $rx = [Math]::Min($fw - 1, ${x}); $ry = [Math]::Min($fh - 1, ${y}); $rw = [Math]::Max(1, [Math]::Min(${width}, $fw - $rx)); $rh = [Math]::Max(1, [Math]::Min(${height}, $fh - $ry)); $src = $raw.Clone([System.Drawing.Rectangle]::new($rx, $ry, $rw, $rh), $raw.PixelFormat)`
        : "  $rx = 0; $ry = 0; $rw = $fw; $rh = $fh; $src = $raw",
      "  $ow = $src.Width; $oh = $src.Height",
      `  $maxD = ${this.maxDimension}`,
      "  $scale = 1.0",
      "  if ($ow -gt $maxD -or $oh -gt $maxD) { $scale = [Math]::Min($maxD / $ow, $maxD / $oh) }",
      "  $nw = [Math]::Max(1, [int][Math]::Round($ow * $scale))",
      "  $nh = [Math]::Max(1, [int][Math]::Round($oh * $scale))",
      "  $dst = [System.Drawing.Bitmap]::new($src, [System.Drawing.Size]::new($nw, $nh))",
      `  $dst.Save('${escape(output)}', [System.Drawing.Imaging.ImageFormat]::Jpeg)`,
      '  Write-Output "$ow,$oh,$nw,$nh,$rx,$ry,$fw,$fh"',
      "} finally {",
      "  if ($dst) { $dst.Dispose() }",
      "  if ($src -and -not [object]::ReferenceEquals($src, $raw)) { $src.Dispose() }",
      "  if ($raw) { $raw.Dispose() }",
      "}"
    ].join("\r\n");
    const invocation = PowerShellEncoder.encode(script, this.tmpDir, "vis_prep");
    try {
      const { stdout } = await runCapturedCommand("powershell.exe", invocation.args, { timeout: 15000 });
      const [origW, origH, sentW, sentH, cropX, cropY, fullW, fullH] = stdout.trim().split(",").map(Number);
      return {
        jpegPath: output,
        origW,
        origH,
        sentW,
        sentH,
        cropApplied: crop ? { x: cropX, y: cropY, width: origW, height: origH, fullWidth: fullW, fullHeight: fullH } : null
      };
    } finally {
      invocation.cleanup();
    }
  }
}

class VisionClient {
  static systemHint(prepared) {
    return [
      `图片原始分辨率：${prepared.origW}x${prepared.origH}。`,
      "当用户询问界面元素坐标 (x, y) 或点击位置时，必须返回 0 到 1000 范围的归一化坐标，并包含 {\"x\": 0..1000, \"y\": 0..1000} 格式的 JSON 对象。"
    ].join(" ");
  }

  static async primary({ key, model, payloadFile, tmpDir, proxy }) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const configFile = path.join(tmpDir, `vis_cfg_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.cfg`);
    fs.writeFileSync(configFile, `header = "x-goog-api-key: ${String(key).replace(/[\r\n"\\]/g, "")}"\n`, { encoding: "utf8", mode: 0o600 });
    const args = ["-sS", "-X", "POST", "-H", "Content-Type: application/json", "-K", configFile, "--data-binary", `@${payloadFile}`, "--max-time", "45"];
    if (proxy) args.push("--proxy", proxy);
    args.push(url);
    try {
      const { stdout } = await runCapturedCommand("curl.exe", args, { timeout: 50000 });
      const response = JSON.parse(stdout);
      if (response.error) throw new Error(`Gemini API error ${response.error.code || ""}: ${response.error.message || "unknown"}`);
      const text = (response.candidates?.[0]?.content?.parts || []).map((part) => part.text || "").filter(Boolean).join("\n").trim();
      if (!text) throw new Error(`主视觉通道返回空内容（${response.promptFeedback?.blockReason || response.candidates?.[0]?.finishReason || "empty"}）`);
      return text;
    } finally {
      try { fs.rmSync(configFile, { force: true }); } catch {}
    }
  }

  static async fallback({ url, models, prompt, hint, base64, tmpDir, proxy }) {
    const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url);
    let lastError = null;
    for (const model of models) {
      const payload = JSON.stringify({
        model,
        stream: false,
        max_tokens: 1024,
        messages: [{ role: "user", content: [
          { type: "text", text: `${hint}\n\n用户请求：${prompt}` },
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64}` } }
        ] }]
      });
      try {
        let data;
        if (!local && proxy) {
          const file = path.join(tmpDir, `vis_fb_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.json`);
          fs.writeFileSync(file, payload, "utf8");
          try {
            const { stdout } = await runCapturedCommand("curl.exe", ["-sS", "-X", "POST", "-H", "Content-Type: application/json", "--data-binary", `@${file}`, "--max-time", "35", "--proxy", proxy, url], { timeout: 40000 });
            data = JSON.parse(stdout);
          } finally {
            try { fs.rmSync(file, { force: true }); } catch {}
          }
        } else {
          const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal: AbortSignal.timeout(35000) });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          data = await response.json();
        }
        const text = String(data?.choices?.[0]?.message?.content || "").trim();
        if (text) return { text, model };
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`备用视觉通道失败：${lastError?.message || "无有效响应"}`);
  }
}

class LogCompactor {
  static condense(rawText, { maxChars = 6000, headLines = 30, tailLines = 45 } = {}) {
    if (!rawText || typeof rawText !== "string") return { compacted: false, originalChars: 0, text: "" };
    if (rawText.length <= maxChars) return { compacted: false, originalChars: rawText.length, text: rawText };
    const lines = rawText.split(/\r?\n/);
    const keep = new Set();
    for (let index = 0; index < Math.min(headLines, lines.length); index++) keep.add(index);
    for (let index = Math.max(0, lines.length - tailLines); index < lines.length; index++) keep.add(index);
    const pattern = /\b(error|err!|exception|fatal|failed|failure|traceback|syntaxerror|typeerror|referenceerror|enoent|econnrefused|unhandled|exit code [1-9])\b|报错|失败|异常/i;
    let errors = 0;
    for (let index = headLines; index < Math.max(headLines, lines.length - tailLines); index++) {
      if (!pattern.test(lines[index])) continue;
      errors++;
      if (index > 0) keep.add(index - 1);
      keep.add(index);
      if (index + 1 < lines.length) keep.add(index + 1);
      if (errors >= 40) break;
    }
    const output = [];
    let previous = -1;
    for (const index of [...keep].sort((a, b) => a - b)) {
      if (previous !== -1 && index > previous + 1) output.push(`... [省略 ${index - previous - 1} 行] ...`);
      output.push(`${index + 1}: ${lines[index]}`);
      previous = index;
    }
    let text = output.join("\n");
    if (text.length > maxChars) {
      const half = Math.floor(maxChars / 2) - 40;
      text = half <= 0
        ? text.slice(0, Math.max(0, maxChars))
        : `${text.slice(0, half)}\n... [已裁剪 ${text.length - maxChars} 字符] ...\n${text.slice(-half)}`;
    }
    return { compacted: true, originalChars: rawText.length, originalLines: lines.length, errorLinesMatched: errors, text };
  }
}

class MemoryStore {
  static #read(file) {
    return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }

  static #tail(text, { maxChars, tailLines }) {
    const all = String(text || "");
    const lines = all ? all.split(/\r?\n/) : [];
    let working = all;
    let truncated = false;
    if (tailLines > 0 && lines.length > tailLines) {
      working = lines.slice(-tailLines).join("\n");
      truncated = true;
    }
    if (maxChars > 0 && working.length > maxChars) {
      let sliced = working.slice(-maxChars);
      const first = sliced.indexOf("\n");
      if (first > 0 && first < Math.min(240, Math.floor(maxChars * 0.2))) sliced = sliced.slice(first + 1);
      working = sliced;
      truncated = true;
    }
    return { text: working, truncated, totalChars: all.length, returnedChars: working.length, totalLines: lines.length };
  }

  static access({ action = "read", query = "", entry = "", memoryPath, sidecarPath, maxMainLines = 100, maxChars = 12000, tailLines = 0 }) {
    if (action === "read") {
      const main = this.#tail(this.#read(memoryPath), { maxChars: Math.max(1000, Math.min(48000, Number(maxChars) || 12000)), tailLines });
      const sideText = this.#read(sidecarPath);
      const sideBudget = sideText ? Math.max(1500, Math.floor(maxChars * 0.35)) : 0;
      const side = this.#tail(sideText, { maxChars: sideBudget || maxChars, tailLines });
      const truncated = main.truncated || side.truncated;
      return {
        ok: true,
        action: "read",
        memoryPath,
        mainLines: main.totalLines,
        mainTotalChars: main.totalChars,
        sidecarPath,
        sidecarLines: side.totalLines,
        sidecarTotalChars: side.totalChars,
        truncated,
        ...(truncated ? { hint: "仅返回最新尾部以保护上下文，可使用 action='search' 检索旧记录或增大 maxChars。" } : {}),
        mainContent: main.text || "(MEMORY.md 不存在)",
        sidecarContent: side.text || ""
      };
    }
    if (action === "search") {
      if (!query.trim()) throw new Error("action='search' 需要提供 query。");
      const needle = query.trim().toLowerCase();
      const matches = [];
      for (const [label, file] of [["MEMORY.md", memoryPath], ["MEMORY.gemini.md", sidecarPath]]) {
        const text = this.#read(file);
        text.split(/\r?\n/).forEach((line, index) => {
          if (line.toLowerCase().includes(needle)) matches.push(`${label}:${index + 1}: ${line}`);
        });
      }
      return { ok: true, action: "search", query, matchCount: matches.length, matches: matches.slice(0, 60) };
    }
    if (action === "append") {
      const cleaned = String(entry || "").trim();
      if (!cleaned) throw new Error("action='append' 需要提供 entry。");
      const lines = cleaned.split(/\r?\n/);
      if (lines.length > 10) throw new Error(`拒绝写入：entry 有 ${lines.length} 行（单次最多 10 行）。`);
      const today = formatDayStamp();
      const formatted = cleaned.startsWith("## ") || cleaned.startsWith("- ")
        ? `\n${cleaned}\n`
        : `\n## [${today}] Gemini Note\n- ${cleaned}\n`;
      const mainText = this.#read(memoryPath);
      const mainLines = mainText ? mainText.split(/\r?\n/).length : 0;
      const sidecar = Boolean(sidecarPath) && (!memoryPath || mainLines + lines.length + 2 > maxMainLines);
      const target = sidecar ? sidecarPath : memoryPath;
      if (!target) throw new Error("未配置 memoryPath 或 sidecarPath。");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (!fs.existsSync(target)) {
        fs.writeFileSync(target, sidecar
          ? `# MEMORY (Gemini Shared Sidecar)\n\n> 溢出记录与主文件各有独立配额（${maxMainLines} 行）。\n`
          : "# MEMORY\n", "utf8");
      }
      fs.appendFileSync(target, formatted, "utf8");
      return {
        ok: true,
        action: "append",
        targetPath: target,
        routedToSidecar: sidecar,
        reason: sidecar ? `主记忆文件已有 ${mainLines} 行（阈值 ${maxMainLines}），已写入附属文件。` : "已写入主记忆文件。"
      };
    }
    throw new Error(`不支持的 action：${action}`);
  }
}

class StorageCleaner {
  static run({ auditLog, tasksDir, trashDir, spillDir, maxAuditBytes = 5 * 1024 * 1024, maxTasks = 100, maxTrashAgeDays = 14 } = {}) {
    const report = { auditTrimmed: false, tasksRemoved: 0, trashRemoved: 0, editBackupsRemoved: 0, spillsRemoved: 0 };
    try {
      if (auditLog && fs.existsSync(auditLog) && fs.statSync(auditLog).size > maxAuditBytes) {
        const keep = Math.floor(maxAuditBytes * 0.4);
        let tail = fs.readFileSync(auditLog).subarray(-keep);
        const newline = tail.indexOf(0x0a);
        if (newline >= 0 && newline + 1 < tail.length) tail = tail.subarray(newline + 1);
        fs.writeFileSync(auditLog, tail);
        report.auditTrimmed = true;
      }
    } catch {}
    try {
      if (tasksDir && fs.existsSync(tasksDir)) {
        const tasks = fs.readdirSync(tasksDir).filter((name) => name.endsWith(".json")).map((name) => {
          const full = path.join(tasksDir, name);
          try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
        }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
        for (const task of tasks.slice(maxTasks)) {
          try {
            if (JSON.parse(fs.readFileSync(task.full, "utf8")).status === "running") continue;
            fs.rmSync(task.full, { force: true });
            report.tasksRemoved++;
          } catch {}
        }
      }
    } catch {}
    const prune = (directory, days, key) => {
      try {
        if (!directory || !fs.existsSync(directory)) return;
        const cutoff = Date.now() - days * 86400 * 1000;
        for (const name of fs.readdirSync(directory)) {
          const full = path.join(directory, name);
          try {
            if (fs.statSync(full).mtimeMs < cutoff) {
              fs.rmSync(full, { recursive: true, force: true });
              report[key]++;
            }
          } catch {}
        }
      } catch {}
    };
    prune(trashDir, maxTrashAgeDays, "trashRemoved");
    prune(PATCH_BACKUP_DIR, 7, "editBackupsRemoved");
    prune(spillDir, 2, "spillsRemoved");
    return report;
  }
}

export async function discoverProxyEndpoint() {
  return ProxyResolver.detect();
}

export async function analyzeImageWithModel({ imagePath, prompt, tmpDir, model = "gemini-3.5-flash-lite", maxDimension = 1280, crop = null, apiKey, fallbackUrl = "", fallbackModels }) {
  const key = apiKey || process.env.GEMINI_API_KEY || "";
  const prepared = await new VisualInputNormalizer(tmpDir, maxDimension, crop).prepare(imagePath);
  const payloadFile = path.join(tmpDir, `vis_req_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.json`);
  try {
    const base64 = fs.readFileSync(prepared.jpegPath).toString("base64");
    const hint = VisionClient.systemHint(prepared);
    const payload = {
      contents: [{ parts: [{ text: `${hint}\n\n用户请求：${prompt}` }, { inline_data: { mime_type: "image/jpeg", data: base64 } }] }],
      generationConfig: { temperature: 0.1 }
    };
    fs.writeFileSync(payloadFile, JSON.stringify(payload), "utf8");
    const proxy = await ProxyResolver.detect();
    let answer = "";
    let usedModel = model;
    let primaryError = null;
    if (key) {
      try {
        answer = await VisionClient.primary({ key, model, payloadFile, tmpDir, proxy });
      } catch (error) {
        primaryError = String(error?.message || error).replace(/([?&]key=)[^&\s"']+/gi, "$1***");
      }
    } else {
      primaryError = "GEMINI_API_KEY 未配置";
    }
    let fallbackUsed = false;
    if (!answer) {
      const endpoint = String(fallbackUrl || process.env.VISION_FALLBACK_URL || "").trim();
      if (!endpoint) throw new Error(`主视觉通道失败：${primaryError}；未配置备用端点。`);
      const models = Array.isArray(fallbackModels) && fallbackModels.length
        ? fallbackModels
        : (process.env.VISION_FALLBACK_MODELS ? process.env.VISION_FALLBACK_MODELS.split(",").map((item) => item.trim()).filter(Boolean) : ["Kimi-K2.5", "DeepSeek-V4-Flash"]);
      const fallback = await VisionClient.fallback({ url: endpoint, models, prompt, hint, base64, tmpDir, proxy });
      answer = fallback.text;
      usedModel = fallback.model;
      fallbackUsed = true;
    }
    return {
      model: usedModel,
      ...(fallbackUsed ? { fallbackUsed: true, primaryError } : {}),
      originalSize: { width: prepared.origW, height: prepared.origH },
      sentSize: { width: prepared.sentW, height: prepared.sentH },
      ...(prepared.cropApplied ? { cropApplied: prepared.cropApplied } : {}),
      answer: answer || "（空模型响应）"
    };
  } finally {
    for (const file of [prepared.jpegPath, payloadFile]) {
      try { fs.rmSync(file, { force: true }); } catch {}
    }
  }
}

export function condenseLogText(rawText, options) {
  return LogCompactor.condense(rawText, options);
}

export function accessSharedMemory(options) {
  return MemoryStore.access(options);
}

export function trimLocalStorage(options) {
  return StorageCleaner.run(options);
}
