// Gemini Pilot Hub - MCP 工具组与拼写建议。
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 工具分组表，core 包含文件、检索、图片保存、负载状态、系统检查和流水线能力。
 */
export const TOOL_GROUPS = Object.freeze({
  core: new Set([
    "list_dir", "read_file", "write_file", "edit_file", "find_files", "grep_search", "code_outline", "fs_manage",
    "save_image_asset", "batch_read", "batch_edit", "batch_search", "batch_outline", "project_bootstrap", "load_guard_status",
    "load_guard_recover", "system_inspect", "run_pipeline"
  ]),
  git: new Set(["git_inspect", "git_action"]),
  exec: new Set(["run_shell", "run_script", "run_checks", "project_diagnostics", "manage_process", "terminal_session"]),
  agents: new Set([
    "dispatch_agent", "dispatch_antigravity", "dispatch_gemini_cli", "wait_task", "get_task_status", "list_tasks", "cancel_task",
    "list_antigravity_conversations", "read_conversation_transcript"
  ]),
  memory: new Set(["local_memory"]),
  desktop: new Set([
    "desktop_list_windows", "desktop_get_window_state", "desktop_get_desktop_state", "desktop_bring_to_front", "desktop_click",
    "desktop_drag", "desktop_type_text", "desktop_hotkey", "desktop_scroll", "desktop_clipboard", "desktop_run_steps",
    "desktop_window_control", "vision_inspect", "desktop_ocr_find", "desktop_find_image"
  ]),
  browser: new Set(["browser_devtools", "browser_cua", "browser_ask_user"]),
  mcp_hub: new Set(["mcp_hub"])
});

const TOOL_TO_GROUP = new Map();
for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
  for (const tool of tools) TOOL_TO_GROUP.set(tool, group);
}

/** 规范化配置中的工具组列表，未知分组会被忽略。 */
export function normalizeToolGroups(groups) {
  if (!Array.isArray(groups)) return [];
  return [...new Set(groups.map((group) => String(group || "").trim().toLowerCase()).filter((group) => Object.hasOwn(TOOL_GROUPS, group)))];
}

/** 判断工具是否在当前工具组白名单内，空白名单表示不限制。 */
export function isToolEnabledForGroups(toolName, groups) {
  const normalized = normalizeToolGroups(groups);
  // 显式配置未知组时拒绝访问，防止拼写错误导致开放全部工具。
  if (normalized.length === 0) { return groups == null || (Array.isArray(groups) && groups.length === 0); }
  const group = TOOL_TO_GROUP.get(String(toolName || ""));
  return Boolean(group && normalized.includes(group));
}

/** 返回工具所属组，未注册工具返回空字符串。 */
export function getToolGroup(toolName) {
  return TOOL_TO_GROUP.get(String(toolName || "")) || "";
}

function levenshtein(left, right) {
  const a = String(left || "");
  const b = String(right || "");
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** 为未知工具名返回有限的编辑距离建议，避免向客户端回显任意内部路径。 */
export function suggestToolName(input, toolNames = []) {
  const source = String(input || "").trim();
  const candidates = [...new Set(toolNames.map(String))]
    .map((name) => ({ name, distance: levenshtein(source.toLowerCase(), name.toLowerCase()) }))
    .filter((item) => item.distance <= Math.max(2, Math.floor(source.length * 0.35)))
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  return candidates.slice(0, 3).map((item) => item.name);
}

export function listToolNames() {
  return [...TOOL_TO_GROUP.keys()];
}
