// Gemini Pilot Hub - 声明式安全流水线运行时。
// SPDX-License-Identifier: AGPL-3.0-only

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BATCH_TOOLS = new Set(["batch_read", "batch_search", "batch_outline", "batch_edit"]);
// 仅任务查询和等待结果使用任务终态，取消请求自身成功时不应判为失败。
const TASK_RESULTS = new Set(["get_task_status", "wait_task"]);
// 已结束但没有可供后续步骤采用的成功结果。
const FAILED_TASK_STATES = new Set(["failed", "timeout", "cancelled", "orphaned", "not_found"]);
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function isStepReference(value) {
  return /^steps(?:\.|$)/i.test(String(value || "").trim());
}

function resolvePath(value, pathText) {
  let current = value;
  for (const segment of String(pathText || "").split(".")) {
    if (!segment || FORBIDDEN_KEYS.has(segment) || current === null || current === undefined) return undefined;
    if (typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function lookupReference(expression, stepMap) {
  const match = String(expression || "").trim().match(/^steps\.([A-Za-z0-9_-]+)(?:\.(text|json(?:\.([A-Za-z0-9_.-]+))?))?$/);
  if (!match) return undefined;
  const step = stepMap.get(match[1]);
  if (!step) return undefined;
  if (!match[2] || match[2] === "text") return step.text;
  if (match[2] === "json") return step.json;
  return resolvePath(step.json, match[3]);
}

function interpolate(value, stepMap, unresolved) {
  if (typeof value === "string") {
    // 同时接受原计划和工具说明中的两种引用写法。
    value = value.replace(/\$\{(steps\.[^{}]+)\}/g, "{{$1}}");
    const exact = value.match(/^\{\{\s*([^}]+)\s*\}\}$/);
    if (exact) {
      const resolved = lookupReference(exact[1], stepMap);
      if (resolved !== undefined) return resolved;
      if (isStepReference(exact[1])) unresolved.push(exact[0]);
      return value;
    }
    return value.replace(/\{\{\s*([^}]+)\s*\}\}/g, (full, expression) => {
      const resolved = lookupReference(expression, stepMap);
      if (resolved !== undefined) return typeof resolved === "string" ? resolved : JSON.stringify(resolved);
      if (isStepReference(expression)) unresolved.push(full);
      return full;
    });
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, stepMap, unresolved));
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) { unresolved.push(key); continue; }
      output[key] = interpolate(child, stepMap, unresolved);
    }
    return output;
  }
  return value;
}

function textAndJson(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const textBlocks = blocks.filter((block) => block?.type === "text" && typeof block.text === "string");
  const media = blocks.filter((block) => block && typeof block === "object" && block.type !== "text");
  const text = textBlocks.map((block) => block.text).join("\n");
  let json = null;
  if (textBlocks.length) {
    try { json = JSON.parse(textBlocks[0].text); } catch {
      try { json = JSON.parse(text); } catch {}
    }
  }
  return { text, json, media };
}

function failedTask(task) {
  const abnormalExit = typeof task?.exitCode === "number" && task.exitCode !== 0;
  return abnormalExit || FAILED_TASK_STATES.has(task?.status);
}

function semanticFailure(tool, json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  if (json.ok === false || json.allPassed === false) return true;
  // 批量等待可能同时包含完成、失败和缺失任务，不能用完成数量判断是否成功。
  if (TASK_RESULTS.has(tool)) {
    const missing = Array.isArray(json.missingIds) && json.missingIds.length > 0;
    const batchFailed = Array.isArray(json.tasks) && json.tasks.some(failedTask);
    return missing || batchFailed || failedTask(json);
  }
  return BATCH_TOOLS.has(tool)
    && Array.isArray(json.results)
    && json.results.length > 0
    && json.results.every((item) => item && item.ok === false);
}

function clipText(value, limit) {
  const text = String(value || "");
  const suffix = "...[truncated]";
  if (text.length <= limit) return text;
  if (limit <= suffix.length) return text.slice(0, limit);
  return `${text.slice(0, limit - suffix.length)}${suffix}`;
}

function fitPayload(payloadFactory, maxOutputChars, outputValues) {
  const make = (values, compact = false) => payloadFactory(values, compact);
  const full = make(outputValues, false);
  if (full.length <= maxOutputChars) return { text: full, truncated: false };

  const values = outputValues.map((item) => item === null ? null : String(item));
  // 对实际序列化后的长度作二分搜索，短步骤释放的预算由长步骤平分。
  let best = make(values.map(() => null), true);
  let low = 0;
  let high = maxOutputChars;
  while (low <= high) {
    const share = Math.floor((low + high) / 2);
    const candidate = make(values.map(value => value === null ? null : clipText(value, share)), true);
    if (candidate.length <= maxOutputChars) {
      best = candidate;
      low = share + 1;
    } else {
      high = share - 1;
    }
  }
  // 元数据本身超预算时保留结构化摘要，避免截断 JSON 字符串。
  if (best.length > maxOutputChars) {
    const summary = JSON.parse(best);
    summary.steps = [];
    while (JSON.stringify(summary).length > maxOutputChars) {
      summary.finalOutput = summary.finalOutput.slice(0, Math.floor(summary.finalOutput.length / 2));
    }
    best = JSON.stringify(summary);
  }
  return { text: best, truncated: true };
}

/**
 * 执行最多 15 步的声明式工具流水线，所有真实工具调用由调用方注入策略包装器。
 * @param {object} options 流水线步骤、调用器与输出限制
 * @returns {Promise<object>} MCP 兼容的文本与媒体结果
 */
export async function runPipeline({
  steps,
  stopOnError = true,
  returnAllSteps = false,
  maxOutputChars = 24000,
  invokeInternalTool,
  isToolAvailable = () => true,
  signal
}) {
  const startedAt = Date.now();
  const safeSteps = Array.isArray(steps) ? steps : [];
  const limit = Math.max(1000, Math.min(48000, Number(maxOutputChars) || 24000));
  const validationError = (message) => ({
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: clipText(message, 150), completedSteps: 0, executedSteps: 0, invokedSteps: 0, failedSteps: 0, totalSteps: safeSteps.length, elapsedMs: Date.now() - startedAt, steps: [], finalOutput: "" }, null, 2) }],
    isError: true
  });

  if (safeSteps.length < 1 || safeSteps.length > 15) return validationError("流水线步骤数必须在 1 到 15 之间。");
  const aliases = new Set();
  for (let index = 0; index < safeSteps.length; index += 1) {
    const item = safeSteps[index] || {};
    if (item.id !== undefined && item.id !== "") {
      const id = String(item.id);
      if (!STEP_ID_RE.test(id) || /^\d+$/.test(id) || FORBIDDEN_KEYS.has(id) || id !== item.id) {
        return validationError(`第 ${index} 步别名无效，别名不能是纯数字且只能包含字母、数字、下划线和连字符。`);
      }
      if (aliases.has(id)) return validationError(`流水线存在重复步骤别名：${id}。`);
      aliases.add(id);
    }
    // 工具组禁用和未知工具与直接调用共用 404，流水线自身禁止嵌套的操作保持参数错误。
    if (!item.tool || !isToolAvailable(String(item.tool))) {
      const error = validationError(`第 ${index} 步调用了未知或当前禁用的工具：${String(item.tool || "")}。`);
      if (item.tool && !["run_pipeline", "load_guard_recover", "mcp_hub"].includes(item.tool)) {
        error.structuredContent = {ok:false, status:404, code:"TOOL_UNAVAILABLE", index};
      }
      return error;
    }
  }

  const stepMap = new Map();
  const summaries = [];
  const outputs = [];
  const mediaBlocks = [];
  let lastText = "";
  let failed = false;
  let handoffRequired = false;
  let firstPolicyFailure;
  let invokedSteps = 0;
  const maxMedia = 8;

  for (let index = 0; index < safeSteps.length; index += 1) {
    const step = safeSteps[index] || {};
    const id = step.id || String(index);
    const tool = String(step.tool || "");
    if (signal?.aborted) {
      const message = `客户端在第 ${index} 步前取消了流水线。`;
      summaries.push({ index, id, tool, ok: false, aborted: true, error: message });
      outputs.push(message);
      failed = true;
      break;
    }
    if (tool === "run_pipeline") {
      const message = "禁止递归调用 run_pipeline。";
      summaries.push({ index, id, tool, ok: false, error: message });
      outputs.push(message);
      failed = true;
      if (stopOnError && !step.continueOnError) break;
      continue;
    }

    const unresolved = [];
    const args = interpolate(step.arguments || {}, stepMap, unresolved);
    if (unresolved.length) {
      const message = `第 ${index} 步存在未解析的步骤引用：${[...new Set(unresolved)].slice(0, 5).join(", ")}。`;
      summaries.push({ index, id, tool, ok: false, error: message });
      outputs.push(message);
      failed = true;
      if (stopOnError && !step.continueOnError) break;
      continue;
    }

    const stepStarted = Date.now();
    invokedSteps += 1;
    let result;
    try {
      result = await invokeInternalTool(tool, args, { signal });
    } catch (error) {
      result = { content: [{ type: "text", text: `[流水线步骤异常] ${error?.message || error}` }], isError: true };
    }
    const parsed = textAndJson(result);
    handoffRequired = tool === "browser_ask_user" && parsed.json?.handoffRequired === true;
    const ok = !result?.isError && !handoffRequired && !semanticFailure(tool, parsed.json);
    const mediaTypes = parsed.media.map((block) => block.mimeType || block.type || "unknown");
    const record = { text: parsed.text, json: parsed.json, ok };
    stepMap.set(String(index), record);
    if (step.id) stepMap.set(String(step.id), record);
    const detail = result?.structuredContent;
    const errorFields = {};
    // 只传播网关认可的错误码，保留第一处失败步骤供 REST 和 MCP 统一定位。
    if (!ok && [403, 404, 409, 423, 429].includes(detail?.status)) {
      errorFields.status = detail.status;
      errorFields.code = detail.code;
      firstPolicyFailure ??= {ok:false, ...errorFields, tool, index, id};
    }
    summaries.push({ index, id, tool, ok, ...errorFields, durationMs: Date.now() - stepStarted, outputChars: parsed.text.length, ...(parsed.media.length ? { mediaCount: parsed.media.length, mediaTypes } : {}) });
    outputs.push(returnAllSteps || !ok ? parsed.text : null);
    lastText = parsed.text;
    for (const block of parsed.media) {
      if (mediaBlocks.length < maxMedia) mediaBlocks.push(block);
    }
    if (!ok) {
      failed = true;
      // 需要人工确认时必须交还控制权，继续处理普通错误的选项不构成人工确认。
      if (handoffRequired) { break; }
      if (stopOnError && !step.continueOnError) break;
    }
  }

  const finalOutput = lastText || (mediaBlocks.length ? `[${mediaBlocks.length} 个非文本结果已保留]` : "");
  const payloadFactory = (clippedOutputs, compact) => {
    const stepRows = summaries.map((summary, index) => {
      const row = compact
        ? { index: summary.index, id: summary.id, tool: summary.tool, ok: summary.ok }
        : { ...summary };
      if (clippedOutputs[index] !== null && clippedOutputs[index] !== undefined) row.output = clippedOutputs[index];
      return row;
    });
    return JSON.stringify({
      ok: !failed,
      ...(handoffRequired ? { handoffRequired: true } : {}),
      completedSteps: summaries.filter((item) => item.ok).length,
      executedSteps: summaries.length,
      invokedSteps,
      failedSteps: summaries.filter((item) => !item.ok).length,
      totalSteps: safeSteps.length,
      elapsedMs: Date.now() - startedAt,
      ...(mediaBlocks.length ? { attachedMediaCount: mediaBlocks.length } : {}),
      ...(compact ? { outputTruncated: true } : {}),
      steps: stepRows,
      finalOutput: compact ? clipText(finalOutput, Math.floor(limit * 0.4)) : finalOutput
    }, compact ? undefined : 2);
  };
  const fitted = fitPayload(payloadFactory, limit, outputs.map((value) => value === null ? null : value));
  return {
    content: [{ type: "text", text: fitted.text }, ...mediaBlocks],
    ...(firstPolicyFailure ? { structuredContent: firstPolicyFailure } : {}),
    ...(failed ? { isError: true } : {})
  };
}
