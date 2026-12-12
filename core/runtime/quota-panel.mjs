// Gemini Pilot Hub - 跨平台额度面板数据与 HTML 渲染。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";

const MAX_ERROR_LINES = 80;
const MAX_IMAGE_OPERATIONS = 40;
const MAX_TAIL_BYTES = 512 * 1024;

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function readTailLines(filePath, limit) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const stat = fs.statSync(filePath);
    const start = Math.max(0, stat.size - MAX_TAIL_BYTES);
    const fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(Math.max(0, stat.size - start));
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buffer.toString("utf8").split(/\r?\n/).filter(Boolean);
    return lines.slice(-Math.max(1, limit));
  } catch {
    return [];
  }
}

function readJsonLines(filePath, limit) {
  const rows = [];
  for (const line of readTailLines(filePath, limit * 3)) {
    try {
      rows.push(JSON.parse(line));
    } catch {
      // 损坏的单行审计记录不应阻断面板展示其余记录。
    }
  }
  return rows.slice(-limit);
}

function normalizeUsage(usage) {
  const raw = usage && typeof usage === "object" ? usage : {};
  const items = Array.isArray(raw.items)
    ? raw.items.slice(0, 2).map((item) => ({
        label: String(item?.label || "额度"),
        remainingPct: Number.isFinite(Number(item?.remainingPct)) ? Math.max(0, Math.min(100, Number(item.remainingPct))) : null,
        usedPct: Number.isFinite(Number(item?.usedPct)) ? Math.max(0, Math.min(100, Number(item.usedPct))) : null,
        valueText: String(item?.valueText || "--"),
        resetTime: String(item?.resetTime || ""),
        subText: String(item?.subText || "")
      }))
    : [];
  return {
    status: String(raw.status || (items.length ? "ok" : "unknown")),
    message: String(raw.message || ""),
    updatedAt: String(raw.updatedAt || ""),
    items
  };
}

function buildAccounts(dataDir) {
  const accountFile = path.join(dataDir, "hud-accounts.json");
  const stored = readJsonFile(accountFile);
  if (stored && Array.isArray(stored.accounts) && stored.accounts.length) {
    return {
      activeId: String(stored.activeId || stored.accounts[0]?.id || "default"),
      source: "hud-accounts.json",
      accounts: stored.accounts.map((account) => ({
        id: String(account?.id || "unknown"),
        name: String(account?.name || account?.id || "未命名账号"),
        plan: String(account?.plan || ""),
        usage: normalizeUsage(account?.usage)
      }))
    };
  }

  const legacy = normalizeUsage(readJsonFile(path.join(dataDir, "usage-cache.json")));
  return {
    activeId: "default",
    source: legacy.items.length ? "usage-cache.json" : "暂无额度缓存",
    accounts: [{ id: "default", name: "主账号", plan: "", usage: legacy }]
  };
}

function maskValue(value, maskText) {
  const raw = String(value ?? "");
  return typeof maskText === "function" ? maskText(raw) : raw;
}

function localDayStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 读取跨平台面板所需的额度、图片保存记录和错误日志。
 * 所有数据均来自本地已经落盘的缓存和审计文件，便于核对 Gemini 客户端是否真正完成工具调用。
 */
export function collectQuotaPanelData(dataDir, { maskText } = {}) {
  const accounts = buildAccounts(dataDir);
  const today = localDayStamp();
  const errorPath = path.join(dataDir, "logs", `errors-${today}.log`);
  const auditPath = path.join(dataDir, "audit.jsonl");
  const errors = readTailLines(errorPath, MAX_ERROR_LINES).map((line) => maskValue(line, maskText));
  const imageOperations = readJsonLines(auditPath, MAX_IMAGE_OPERATIONS)
    .filter((row) => row?.tool === "save_image_asset")
    .map((row) => ({
      ts: String(row.ts || ""),
      ok: row.ok !== false,
      requestId: String(row.requestId || ""),
      detail: maskValue(JSON.stringify(row.detail ?? {}), maskText)
    }));
  return {
    generatedAt: new Date().toISOString(),
    source: accounts.source,
    activeId: accounts.activeId,
    accounts: accounts.accounts,
    errors,
    imageOperations,
    errorLog: `logs/errors-${today}.log`,
    auditLog: "audit.jsonl"
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function quotaItem(item) {
  const pct = item.remainingPct == null ? null : Number(item.remainingPct);
  const width = pct == null ? 0 : pct;
  const tone = pct == null ? "muted" : pct >= 40 ? "good" : pct >= 15 ? "warn" : "danger";
  return `<div class="quota-item">
    <div class="quota-line"><span>${escapeHtml(item.label)}</span><strong>${escapeHtml(item.valueText)}</strong></div>
    <div class="bar"><span class="${tone}" style="width:${width}%"></span></div>
    <div class="quota-sub">${escapeHtml(item.subText || (item.resetTime ? `重置 ${item.resetTime}` : "暂无重置时间"))}</div>
  </div>`;
}

function accountCard(account, activeId) {
  const usage = account.usage || {};
  const items = Array.isArray(usage.items) ? usage.items : [];
  const message = usage.message || "尚未同步到额度数据";
  return `<article class="account ${account.id === activeId ? "active" : ""}">
    <div class="account-head"><div><h2>${escapeHtml(account.name)}</h2><span class="account-id">${escapeHtml(account.id)}</span></div>${account.plan ? `<span class="plan">${escapeHtml(account.plan)}</span>` : ""}</div>
    ${items.length ? `<div class="quota-grid">${items.map(quotaItem).join("")}</div>` : `<p class="muted-text">${escapeHtml(message)}</p>`}
    <div class="updated">${usage.updatedAt ? `数据更新于 ${escapeHtml(usage.updatedAt)}` : "等待首次同步"}</div>
  </article>`;
}

/**
 * 渲染手机、Linux 桌面浏览器和普通桌面浏览器都能打开的额度面板。
 * 面板只依赖服务端内嵌数据，不加载第三方脚本或字体，避免移动端跨域和网络依赖。
 */
export function renderQuotaPanelHtml({ data, version, requestId }) {
  const payload = JSON.stringify(data).replace(/</g, "\\u003c");
  const errorList = data.errors.length
    ? data.errors.map((line) => `<li><code>${escapeHtml(line)}</code></li>`).join("")
    : "<li class=\"empty\">今天暂无错误日志</li>";
  const imageList = data.imageOperations.length
    ? data.imageOperations.slice().reverse().map((row) => `<li><span class=\"pill ${row.ok ? "ok" : "bad"}\">${row.ok ? "成功" : "失败"}</span><span>${escapeHtml(row.ts)}</span><code>${escapeHtml(row.detail)}</code></li>`).join("")
    : "<li class=\"empty\">暂无 save_image_asset 调用记录</li>";
  const cards = data.accounts.map((account) => accountCard(account, data.activeId)).join("");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Gemini Pilot Hub 额度面板</title>
<style>
:root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#e5eefb;background:#08111f;line-height:1.45}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 10% 0%,#17365d 0,#08111f 42%,#050912 100%);min-height:100vh}.shell{width:min(1080px,100%);margin:0 auto;padding:24px 18px 40px}.hero{display:flex;justify-content:space-between;gap:18px;align-items:flex-start;margin-bottom:20px}.eyebrow{color:#7dd3fc;text-transform:uppercase;letter-spacing:.12em;font-size:12px;font-weight:700}.hero h1{margin:6px 0 4px;font-size:clamp(25px,5vw,42px);letter-spacing:-.03em}.hero p{margin:0;color:#a8bed9}.actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}.button{border:1px solid #31557e;background:#10243d;color:#e5eefb;border-radius:10px;padding:9px 13px;text-decoration:none;cursor:pointer;font:inherit}.button:hover{background:#17365d}.summary{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:18px}.chip{border:1px solid #264568;background:#0c1c31;border-radius:999px;padding:7px 11px;color:#b9d2ef;font-size:13px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px}.account,.panel{border:1px solid #234567;background:rgba(12,28,49,.84);border-radius:16px;box-shadow:0 16px 40px rgba(0,0,0,.2)}.account{padding:17px}.account.active{border-color:#38bdf8;box-shadow:0 0 0 1px rgba(56,189,248,.22),0 16px 40px rgba(0,0,0,.2)}.account-head{display:flex;justify-content:space-between;gap:12px;align-items:flex-start}.account h2{font-size:18px;margin:0 0 3px}.account-id{font-size:11px;color:#7895b6}.plan,.pill{font-size:11px;font-weight:700;border-radius:999px;padding:4px 8px}.plan{background:#173d59;color:#7dd3fc}.quota-grid{display:grid;gap:14px;margin-top:17px}.quota-line{display:flex;justify-content:space-between;gap:10px;color:#b7c9df;font-size:13px}.quota-line strong{color:#f8fbff}.bar{height:8px;border-radius:999px;background:#1c3049;overflow:hidden;margin:7px 0}.bar span{display:block;height:100%;border-radius:999px}.bar .good{background:#34d399}.bar .warn{background:#fbbf24}.bar .danger{background:#fb7185}.bar .muted{background:#64748b}.quota-sub,.updated,.muted-text{color:#8ea7c5;font-size:12px}.updated{margin-top:16px}.section{margin-top:22px}.section h2{font-size:17px;margin:0 0 10px}.panel{padding:15px}.log-list{list-style:none;margin:0;padding:0;display:grid;gap:7px;max-height:340px;overflow:auto}.log-list li{display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;border-bottom:1px solid rgba(93,130,169,.18);padding-bottom:7px;color:#b9cbe0;font-size:12px}.log-list li:last-child{border-bottom:0}.log-list code{white-space:pre-wrap;overflow-wrap:anywhere;color:#d8e6f6;font:12px ui-monospace,SFMono-Regular,Menlo,monospace}.pill.ok{background:#124c3c;color:#7ff0bf}.pill.bad{background:#5a2030;color:#ff9eae}.empty{color:#8ea7c5}.foot{margin-top:18px;color:#7590ad;font-size:12px}@media(max-width:620px){.shell{padding:18px 12px 28px}.hero{display:block}.actions{justify-content:flex-start;margin-top:13px}.account{padding:14px}.panel{padding:12px}}
</style></head><body><main class="shell">
<header class="hero"><div><div class="eyebrow">Gemini Pilot Hub</div><h1>额度与调用复盘</h1><p>iOS、Linux 与桌面浏览器均可查看服务器已落盘的状态。</p></div><div class="actions"><button class="button" onclick="location.reload()">刷新</button></div></header>
<div class="summary"><span class="chip">数据来源：${escapeHtml(data.source)}</span><span class="chip">面板生成：${escapeHtml(data.generatedAt)}</span><span class="chip">服务版本：${escapeHtml(version)}</span></div>
<section class="grid">${cards || `<article class="account"><p class="muted-text">暂无账号额度缓存。请先在已登录的查额环境完成一次同步。</p></article>`}</section>
<section class="section"><h2>图片工具调用记录</h2><div class="panel"><p class="muted-text">记录包含请求号、来源类型、下载确认、本地落盘确认、字节数和 SHA-256，可用于判断 Gemini 端是否完成了工具调用。</p><ul class="log-list">${imageList}</ul></div></section>
<section class="section"><h2>最近错误日志</h2><div class="panel"><p class="muted-text">日志文件：${escapeHtml(data.errorLog)}</p><ul class="log-list">${errorList}</ul></div></section>
<footer class="foot">请求号：${escapeHtml(requestId)} · 页面每 30 秒自动刷新 · 本地日志保留策略由服务端配置决定</footer>
</main><script>const panelData=${payload};setTimeout(()=>location.reload(),30000);</script></body></html>`;
}
