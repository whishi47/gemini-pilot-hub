// Gemini Pilot Hub - 图片与媒体资产落盘保存引擎。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";

const MIME_TO_EXT = Object.freeze({
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "image/avif": ".avif"
});

const SUPPORTED_EXTS = new Set(Object.values(MIME_TO_EXT));
const GENERIC_MIMES = new Set(["", "application/octet-stream", "binary/octet-stream"]);
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 3;

function annotateImageError(error, stage) {
  const wrapped = error instanceof Error ? error : new Error(String(error));
  if (!wrapped.imageStage) wrapped.imageStage = stage;
  if (!wrapped.code) wrapped.code = "IMAGE_ASSET_SAVE_FAILED";
  return wrapped;
}

function normalizeMime(mimeHint = "") {
  return String(mimeHint || "").toLowerCase().split(";")[0].trim();
}

function sniffImageExtension(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ".png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return ".jpg";
  if (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a") return ".gif";
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return ".bmp";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return ".webp";
  if (buffer.length >= 4 && buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0x01 && buffer[3] === 0x00) return ".ico";
  if (buffer.length >= 16 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brands = [];
    for (let offset = 8; offset + 4 <= buffer.length && offset < 64; offset += 4) brands.push(buffer.subarray(offset, offset + 4).toString("ascii"));
    if (brands.includes("avif") || brands.includes("avis")) return ".avif";
  }
  const headText = buffer.subarray(0, Math.min(buffer.length, 4096)).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (/<svg(?:\s|>)/i.test(headText)) return ".svg";
  return null;
}

function detectImageExtension(buffer, mimeHint = "") {
  const cleanMime = normalizeMime(mimeHint);
  if (cleanMime && !GENERIC_MIMES.has(cleanMime) && !cleanMime.startsWith("image/")) {
    throw new Error(`图片响应的 Content-Type 不是图片类型：${cleanMime}`);
  }
  const detected = sniffImageExtension(buffer);
  if (!detected) return null;
  const hinted = MIME_TO_EXT[cleanMime];
  if (hinted && hinted !== detected) {
    throw new Error(`图片响应类型不匹配：Content-Type=${cleanMime}，实际格式=${detected}`);
  }
  return detected;
}

function sanitizeBaseName(rawName) {
  const base = path.basename(String(rawName || ""), path.extname(String(rawName || "")));
  const cleaned = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  return cleaned || `gemini_asset_${Date.now()}`;
}

function parseDataUrl(input) {
  const match = String(input || "").trim().match(/^data:(image\/[a-zA-Z0-9.+-]+)(?:;charset=[^;]+)?(;base64)?,([\s\S]+)$/);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const isBase64 = Boolean(match[2]);
  const payload = match[3];
  const buffer = isBase64
    ? Buffer.from(payload.replace(/\s+/g, ""), "base64")
    : Buffer.from(decodeURIComponent(payload), "utf8");
  const ext = detectImageExtension(buffer, mime);
  if (!ext) throw new Error("Data URL 内容不是受支持的图片格式。");
  return { buffer, mime, ext };
}

function parseRawBase64(input) {
  const cleaned = String(input || "").trim().replace(/\s+/g, "");
  if (cleaned.length < 32 || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
  const buffer = Buffer.from(cleaned, "base64");
  if (!buffer.length) return null;
  const ext = detectImageExtension(buffer, "");
  return ext ? { buffer, ext } : null;
}

function parseIpv4(address) {
  const parts = String(address).split(".").map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

function isPrivateIpv4(address) {
  const parts = parseIpv4(address);
  if (!parts) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168))
    || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0) || a >= 224;
}

function isPrivateIpv6(address) {
  const normalized = String(address).toLowerCase().split("%")[0];
  if (normalized === "::" || normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("ff") || /^fe[89ab]/.test(normalized)) return true;
  if (normalized.startsWith("::ffff:")) {
    const tail = normalized.slice(7);
    const dotted = parseIpv4(tail);
    if (dotted) return isPrivateIpv4(tail);
    const groups = tail.split(":");
    if (groups.length === 2 && groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) {
      const high = Number.parseInt(groups[0], 16);
      const low = Number.parseInt(groups[1], 16);
      return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
  }
  return false;
}

function isPrivateAddress(address) {
  const family = net.isIP(address);
  return family === 4 ? isPrivateIpv4(address) : family === 6 ? isPrivateIpv6(address) : true;
}

async function assertRemoteUrlSafe(urlStr) {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`仅支持 http/https 图片链接，收到协议：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) throw new Error("图片链接不能包含用户名或密码。");
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error(`出于安全原因禁止访问本地网络主机：${host || "(empty)"}`);
  }
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error(`出于安全原因禁止访问私有或回环地址：${host}`);
    return parsed;
  }
  let records;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(`图片主机 DNS 解析失败：${host}（${error?.message || error}）`);
  }
  if (!records.length || records.some((record) => isPrivateAddress(record.address))) {
    throw new Error(`出于安全原因禁止访问解析到私有或回环地址的主机：${host}`);
  }
  return parsed;
}

function requestRemoteResponse(parsed, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    const transport = parsed.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    const request = transport.request(parsed, {
      method: "GET",
      headers: { accept: "image/*,*/*;q=0.8" },
      lookup: (hostname, _options, callback) => {
        dns.lookup(hostname, { all: true, verbatim: true })
          .then((records) => {
            if (!records.length || records.some((record) => isPrivateAddress(record.address))) {
              callback(new Error(`出于安全原因拒绝连接到私有或回环地址：${hostname}`));
              return;
            }
            const selected = records[0];
            callback(null, selected.address, selected.family);
          })
          .catch((error) => callback(error));
      }
    }, (response) => {
      const status = response.statusCode || 0;
      if (REDIRECT_STATUS_CODES.has(status)) {
        const location = response.headers.location;
        response.resume();
        response.once("end", () => finish(null, { status, location }));
        response.once("error", (error) => finish(error));
        return;
      }

      const chunks = [];
      let total = 0;
      response.on("data", (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          response.destroy();
          finish(new Error(`图片大小超过上限（${maxBytes} 字节）。`));
          return;
        }
        chunks.push(chunk);
      });
      response.once("aborted", () => finish(new Error("图片下载连接被远端中止。")));
      response.once("error", (error) => finish(error));
      response.once("end", () => finish(null, {
        status,
        statusMessage: response.statusMessage || "",
        headers: response.headers,
        body: Buffer.concat(chunks, total)
      }));
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`图片下载超时（${timeoutMs}ms）。`)));
    request.once("error", (error) => finish(error));
    request.end();
  });
}

async function fetchRemoteImage(urlStr, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES) {
  let currentUrl = urlStr;
  const visited = new Set();
  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    const parsed = await assertRemoteUrlSafe(currentUrl);
    if (visited.has(parsed.toString())) throw new Error("图片链接重定向形成循环。");
    visited.add(parsed.toString());
    const response = await requestRemoteResponse(parsed, timeoutMs, maxBytes);
    if (REDIRECT_STATUS_CODES.has(response.status)) {
      if (!response.location) throw new Error(`图片下载重定向缺少 Location（HTTP ${response.status}）。`);
      if (redirectCount >= MAX_REDIRECTS) throw new Error(`图片下载重定向次数超过上限（${MAX_REDIRECTS}）。`);
      currentUrl = new URL(response.location, parsed).toString();
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`下载图片失败（HTTP ${response.status} ${response.statusMessage}）`);
    }
    const contentType = response.headers["content-type"] || "";
    const lenHeader = Number(response.headers["content-length"] || 0);
    if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
      throw new Error(`图片大小（${lenHeader} 字节）超出上限（${maxBytes} 字节）。`);
    }
    if (!response.body.length) throw new Error("下载到的图片内容为空。");
    const ext = detectImageExtension(response.body, contentType);
    if (!ext) throw new Error("下载内容不是受支持的图片格式。");
    return { buffer: response.body, ext, sourceKind: "url" };
  }
  throw new Error(`图片下载重定向次数超过上限（${MAX_REDIRECTS}）。`);
}

export async function saveGeneratedImage({
  source,
  destPath,
  fileName = "",
  overwrite = false,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  resolveAllowedPath
}) {
  if (!source || typeof source !== "string" || !source.trim()) {
    throw annotateImageError(new Error("必须提供 source（本地图片路径、http/https 链接、data:image/... 或 base64 字符串）。"), "source_validation");
  }
  if (!destPath || typeof destPath !== "string" || !destPath.trim()) {
    throw annotateImageError(new Error("必须提供 destPath（目标目录路径或目标文件路径）。"), "destination_validation");
  }

  const trimmedSource = source.trim();
  let payload;
  try {
    const dataUrlParsed = parseDataUrl(trimmedSource);
    if (dataUrlParsed) {
      payload = { ...dataUrlParsed, sourceKind: "data_url" };
    } else if (/^https?:\/\//i.test(trimmedSource)) {
      payload = await fetchRemoteImage(trimmedSource, timeoutMs, maxBytes);
    } else {
      const base64Parsed = parseRawBase64(trimmedSource);
      if (base64Parsed) {
        payload = { ...base64Parsed, sourceKind: "base64" };
      } else {
        const resolvedSrc = resolveAllowedPath(trimmedSource);
        if (!fs.existsSync(resolvedSrc)) {
          throw new Error(`源图片文件不存在：${resolvedSrc}`);
        }
        const stat = fs.statSync(resolvedSrc);
        if (!stat.isFile()) {
          throw new Error(`源路径不是文件：${resolvedSrc}`);
        }
        if (stat.size > maxBytes) {
          throw new Error(`源图片大小（${stat.size} 字节）超出上限（${maxBytes} 字节）。`);
        }
        const buffer = fs.readFileSync(resolvedSrc);
        const ext = detectImageExtension(buffer, "");
        if (!ext) throw new Error(`源文件不是受支持的图片格式：${resolvedSrc}`);
        payload = {
          buffer,
          ext,
          sourceKind: "local_file",
          sourcePath: resolvedSrc
        };
      }
    }
  } catch (error) {
    const sourceStage = /^https?:\/\//i.test(trimmedSource) ? "remote_fetch" : /^data:image\//i.test(trimmedSource) ? "data_url_parse" : "source_read";
    throw annotateImageError(error, sourceStage);
  }

  if (!payload?.buffer?.length) {
    throw annotateImageError(new Error("未能解析出有效的图片字节流。"), "source_parse");
  }
  if (payload.buffer.length > maxBytes) {
    throw annotateImageError(new Error(`图片大小（${payload.buffer.length} 字节）超出上限（${maxBytes} 字节）。`), "source_size");
  }

  let tempFile = "";
  try {
    const guardedDest = resolveAllowedPath(destPath);
    const hasExplicitFileName = Boolean(fileName && String(fileName).trim());
    const destExists = fs.existsSync(guardedDest);
    const destStat = destExists ? fs.statSync(guardedDest) : null;
    if (hasExplicitFileName && destExists && !destStat.isDirectory()) {
      throw new Error(`指定了 fileName 时，destPath 必须是目录：${guardedDest}`);
    }
    const looksLikeDir =
      hasExplicitFileName ||
      (destExists ? destStat.isDirectory() : !SUPPORTED_EXTS.has(path.extname(guardedDest).toLowerCase()));

    let finalPath;
    if (looksLikeDir) {
      const requestedExt = hasExplicitFileName ? path.extname(fileName).toLowerCase() : "";
      if (requestedExt && SUPPORTED_EXTS.has(requestedExt) && requestedExt !== payload.ext) {
        throw new Error(`文件名扩展名（${requestedExt}）与图片实际格式（${payload.ext}）不一致。`);
      }
      const base = sanitizeBaseName(fileName || (payload.sourcePath ? path.basename(payload.sourcePath) : `gemini_img_${crypto.randomBytes(3).toString("hex")}`));
      const ext = requestedExt && SUPPORTED_EXTS.has(requestedExt)
        ? requestedExt
        : payload.ext;
      finalPath = path.join(guardedDest, `${base}${ext}`);
    } else {
      const givenExt = path.extname(guardedDest).toLowerCase();
      if (SUPPORTED_EXTS.has(givenExt) && givenExt !== payload.ext) {
        throw new Error(`目标扩展名（${givenExt}）与图片实际格式（${payload.ext}）不一致。`);
      }
      finalPath = destExists ? guardedDest : (SUPPORTED_EXTS.has(givenExt) ? guardedDest : `${guardedDest}${payload.ext}`);
    }

    // 最终落盘路径再次经过路径安全策略校验，防止目录穿越或软链逃逸
    finalPath = resolveAllowedPath(finalPath);

    if (fs.existsSync(finalPath) && !overwrite) {
      throw new Error(`目标图片已存在（设置 overwrite=true 可覆盖）：${finalPath}`);
    }

    fs.mkdirSync(looksLikeDir ? guardedDest : path.dirname(finalPath), { recursive: true });
    const sha256 = crypto.createHash("sha256").update(payload.buffer).digest("hex");
    tempFile = `${finalPath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    fs.writeFileSync(tempFile, payload.buffer);
    fs.renameSync(tempFile, finalPath);
    return {
      ok: true,
      savedPath: finalPath,
      sourceKind: payload.sourceKind,
      bytes: payload.buffer.length,
      sha256,
      overwrite
    };
  } catch (error) {
    throw annotateImageError(error, "destination_write");
  } finally {
    // 临时文件只在写入或替换失败时清理，避免留下半成品。
    if (tempFile && fs.existsSync(tempFile)) {
      try { fs.rmSync(tempFile, { force: true }); } catch {}
    }
  }
}
