// Gemini Pilot Hub - 本地 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
const DEFAULTS = Object.freeze({
  enabled: true,
  windowMs: 5 * 60 * 1000,
  soft: {
    calls: 12,
    responseChars: 80_000,
    writeBytes: 48_000,
    inputChars: 96_000,
    latencyMs: 45_000
  },
  hard: {
    calls: 16,
    responseChars: 110_000,
    writeBytes: 96_000,
    inputChars: 160_000,
    durationMs: 600000
  },
  batchMaxTotalChars: 12_000
});

const MUTATING_TOOLS = new Set([
  "write_file", "edit_file", "batch_edit", "fs_manage", "git_action",
  "run_shell", "run_script", "save_image_asset"
]);
// 硬门阀生效时仍允许以下工具：它们只检查或重置本地门阀，
// 不读写项目内容；否则客户端将只剩状态接口而无法恢复。


const RECOVERY_TOOLS = new Set(["load_guard_status", "load_guard_recover"]);

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function normalizePressureLimits(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  return {
    enabled: source.enabled !== false,
    windowMs: positiveNumber(source.windowMs, DEFAULTS.windowMs),
    soft: {
      calls: positiveNumber(source.soft?.calls, DEFAULTS.soft.calls),
      responseChars: positiveNumber(source.soft?.responseChars, DEFAULTS.soft.responseChars),
      writeBytes: positiveNumber(source.soft?.writeBytes, DEFAULTS.soft.writeBytes),
      inputChars: positiveNumber(source.soft?.inputChars, DEFAULTS.soft.inputChars),
      latencyMs: positiveNumber(source.soft?.latencyMs, DEFAULTS.soft.latencyMs)
    },
    hard: {
      calls: positiveNumber(source.hard?.calls, DEFAULTS.hard.calls),
      responseChars: positiveNumber(source.hard?.responseChars, DEFAULTS.hard.responseChars),
      writeBytes: positiveNumber(source.hard?.writeBytes, DEFAULTS.hard.writeBytes),
      inputChars: positiveNumber(source.hard?.inputChars, DEFAULTS.hard.inputChars),
      durationMs: positiveNumber(source.hard?.durationMs, DEFAULTS.hard.durationMs)
    },
    batchMaxTotalChars: positiveNumber(source.batchMaxTotalChars, DEFAULTS.batchMaxTotalChars)
  };
}

export function countResponseChars(result) {
  if (!result || !Array.isArray(result.content)) return 0;
  return result.content.reduce((total, block) => total + (block?.type === "text" ? String(block.text || "").length : 0), 0);
}

export function measureInputChars(args = {}) {
  try {
    return JSON.stringify(args == null ? {} : args).length;
  } catch {
    return 0;
  }
}

export function measureWriteBytes(toolName, args = {}) {
  const bytes = (value) => Buffer.byteLength(String(value || ""), "utf8");
  if ((toolName === "edit_file" || toolName === "batch_edit") && args.dryRun === true) return 0;
  if (toolName === "write_file") return bytes(args.content);
  if (toolName === "edit_file") return bytes(args.replacement);
  if (toolName === "batch_edit") {
    return (Array.isArray(args.edits) ? args.edits : []).reduce((sum, edit) => sum + bytes(edit?.replacement), 0);
  }
  if (toolName === "local_memory" && args.action === "append") return bytes(args.entry);
  // 图片在保存成功后按实际字节回填，来源路径、URL 和 Base64 已计入输入量。
  return 0;
}

export function isWriteTool(toolName, args = {}) {
  if (toolName === "fs_manage") return ["move", "copy", "delete", "mkdir", "restore_backup", "restore_checkpoint"].includes(args.action);
  if (toolName === "git_action") return ["add", "commit", "push", "pull", "stash", "checkout", "branch"].includes(args.action);
  if (toolName === "batch_edit") return args.dryRun !== true;
  if (toolName === "local_memory") return args.action === "append";
  return MUTATING_TOOLS.has(toolName);
}

export function isHeavyQuery(toolName, args = {}, cfg = DEFAULTS) {
  if (["batch_read", "batch_search", "batch_outline"].includes(toolName)) {
    return Number(args.maxTotalChars || 0) >= cfg.batchMaxTotalChars;
  }
  if (["read_file", "grep_search", "git_inspect", "project_bootstrap", "local_memory"].includes(toolName)) {
    return Number(args.maxChars || args.maxOutputChars || 0) >= cfg.batchMaxTotalChars;
  }
  return false;
}

function trimEvents(events, now, windowMs) {
  const cutoff = now - windowMs;
  while (events.length && events[0].startedAt < cutoff) events.shift();
}

function metricSnapshot(events, now, cfg) {
  trimEvents(events, now, cfg.windowMs);
  const calls = events.length;
  const responseChars = events.reduce((sum, e) => sum + (e.outputChars || 0), 0);
  const writeBytes = events.reduce((sum, e) => sum + (e.writeBytes || 0), 0);
  const inputChars = events.reduce((sum, e) => sum + (e.inputChars || 0), 0);
  const durationMs = events.length ? Math.max(0, now - events[0].startedAt) : 0;
  let consecutiveSlowCalls = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    if ((events[i].latencyMs || 0) < cfg.soft.latencyMs) break;
    consecutiveSlowCalls++;
  }
  const softReasons = [];
  if (calls >= cfg.soft.calls) softReasons.push(`calls>=${cfg.soft.calls}`);
  if (responseChars >= cfg.soft.responseChars) softReasons.push(`responseChars>=${cfg.soft.responseChars}`);
  if (writeBytes >= cfg.soft.writeBytes) softReasons.push(`writeBytes>=${cfg.soft.writeBytes}`);
  if (inputChars >= cfg.soft.inputChars) softReasons.push(`inputChars>=${cfg.soft.inputChars}`);
  if (consecutiveSlowCalls >= 2 || (events.at(-1)?.latencyMs || 0) >= cfg.soft.latencyMs) softReasons.push(`latency>=${cfg.soft.latencyMs}ms`);
  const hardReasons = [];
  if (calls >= cfg.hard.calls) hardReasons.push(`calls>=${cfg.hard.calls}`);
  if (responseChars >= cfg.hard.responseChars) hardReasons.push(`responseChars>=${cfg.hard.responseChars}`);
  if (writeBytes >= cfg.hard.writeBytes) hardReasons.push(`writeBytes>=${cfg.hard.writeBytes}`);
  if (inputChars >= cfg.hard.inputChars) hardReasons.push(`inputChars>=${cfg.hard.inputChars}`);
  if (durationMs >= cfg.hard.durationMs) hardReasons.push(`duration>=${cfg.hard.durationMs}ms`);
  return {
    level: hardReasons.length ? "hard" : softReasons.length ? "soft" : "normal",
    calls, responseChars, writeBytes, inputChars, durationMs, consecutiveSlowCalls,
    softReasons, hardReasons, windowMs: cfg.windowMs,
    windowStartedAt: events[0]?.startedAt || null
  };
}

export function startPressureGuard(configGetter = () => ({})) {
  const events = [];
  let epoch = 0;
  let lastResetAt = null;
  let warnedLevel = "normal";
  const getConfig = () => normalizePressureLimits(configGetter());
  const withState = (snapshot) => ({
    ...snapshot,
    state: snapshot.level === "hard" ? "COMPACT_REQUIRED" : snapshot.level === "soft" ? "WARN" : "NORMAL",
    epoch,
    lastResetAt
  });
  const status = (now = Date.now()) => withState(metricSnapshot(events, now, getConfig()));
  const recent = (limit = 12, now = Date.now()) => {
    const cfg = getConfig();
    trimEvents(events, now, cfg.windowMs);
    return events.slice(Math.max(0, events.length - Math.max(1, Math.min(50, Number(limit) || 12)))).map((event) => ({
      toolName: event.toolName,
      startedAt: new Date(event.startedAt).toISOString(),
      latencyMs: event.latencyMs || 0,
      inputChars: event.inputChars || 0,
      outputChars: event.outputChars || 0,
      writeBytes: event.writeBytes || 0
    }));
  };
  const begin = (toolName, args = {}) => {
    const now = Date.now();
    const cfg = getConfig();
    if (RECOVERY_TOOLS.has(toolName)) {
      return { cfg, event: null, blocked: false, snapshot: withState(metricSnapshot(events, now, cfg)), mutating: false, largeQuery: false };
    }
    trimEvents(events, now, cfg.windowMs);
    const snapshot = metricSnapshot(events, now, cfg);
    const mutating = isWriteTool(toolName, args);
    const largeQuery = isHeavyQuery(toolName, args, cfg);
    // 硬门阀触发后暂停所有可能扩大上下文的工具；若此时仍允许小读取，
    // 云端会话会在门阀判定应结束本轮后继续膨胀，因此必须一并拦截。

    const exempt = RECOVERY_TOOLS.has(toolName);
    const blocked = Boolean(cfg.enabled && snapshot.level === "hard" && !exempt);
    const event = {
      startedAt: now,
      toolName,
      inputChars: measureInputChars(args),
      writeBytes: measureWriteBytes(toolName, args),
      outputChars: 0,
      latencyMs: 0,
      blocked
    };
    if (!blocked) events.push(event);
    const current = withState(metricSnapshot(events, now, cfg));
    return { cfg, event, blocked, snapshot: current, mutating, largeQuery };
  };
  const finish = (token, result) => {
    const now = Date.now();
    if (!token?.event) return status(now);
    if (token?.blocked) return status(now);
    token.event.latencyMs = Math.max(0, now - token.event.startedAt);
    token.event.outputChars = countResponseChars(result);
    return status(now);
  };
  const shouldWarn = (snapshot) => {
    const level = snapshot?.level || "normal";
    if (level === "normal") {
      warnedLevel = "normal";
      return false;
    }
    if (warnedLevel === level) return false;
    warnedLevel = level;
    return true;
  };
  const reset = (reason = "manual") => {
    const before = status();
    events.length = 0;
    epoch += 1;
    lastResetAt = new Date().toISOString();
    warnedLevel = "normal";
    const after = status();
    return { reason: String(reason || "manual"), before, after, resetAt: lastResetAt };
  };
  return { begin, finish, status, recent, shouldWarn, reset };
}

export const PRESSURE_LIMITS = DEFAULTS;
