// Gemini Pilot Hub - 本地 Agent 预设、技能目录扫描与异步派发模块
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";
import { discoverProxyEndpoint } from "../runtime/memory-vision.mjs";
import { supportsWinSandboxMode } from "./process-utils.mjs";

export function createBuiltinAgentSpecs(localAppData) {
  return {
    agy: {
      label: "Antigravity CLI",
      description: "Antigravity local agent (agy.exe) for multi-step coding and automation.",
      commandCandidates: [path.join(localAppData, "agy", "bin", "agy.exe"), "agy.exe", "agy"],
      builtinRunner: "agy",
      defaultEnabledLegacy: true,
      timeoutSec: 600
    },
    gemini: {
      label: "Gemini CLI",
      description: "Official @google/gemini-cli for repo analysis, docs, and coding tasks.",
      commandCandidates: ["gemini.cmd", "gemini"],
      builtinRunner: "gemini",
      defaultEnabledLegacy: true,
      timeoutSec: 180
    },
    claude: {
      label: "Claude Code CLI",
      description: "Claude Code CLI (claude -p) for autonomous coding and refactoring.",
      commandCandidates: ["claude.cmd", "claude.exe", "claude"],
      args: ["-p", "{{prompt}}", "--output-format", "text", "--dangerously-skip-permissions", "--no-session-persistence"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    codex: {
      label: "OpenAI Codex CLI",
      description: "OpenAI Codex CLI (codex exec) for autonomous repository tasks.",
      commandCandidates: ["codex.cmd", "codex.exe", "codex"],
      globCandidates: [path.join(localAppData, "OpenAI", "Codex", "bin", "*", "codex.exe")],
      args: ["exec", "--skip-git-repo-check", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    cline: {
      label: "Cline CLI",
      description: "Cline terminal coding agent (cline -y) for code edits and checks.",
      commandCandidates: ["cline-cli.exe", "cline.cmd", "cline"],
      args: ["-y", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    opencode: {
      label: "OpenCode CLI",
      description: "OpenCode CLI (opencode run) for multi-provider autonomous coding.",
      commandCandidates: ["opencode.cmd", "opencode.exe", "opencode"],
      args: ["run", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    aider: {
      label: "Aider CLI",
      description: "Aider git-aware CLI (aider --yes-always --message) for focused edits.",
      commandCandidates: ["aider.exe", "aider"],
      args: ["--yes-always", "--no-auto-commits", "--message", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    dsh: {
      label: "DSH Headless CLI",
      description: "DeepSeek Harness headless CLI (dsh headless) for local autonomous tasks.",
      commandCandidates: ["dsh.cmd", "dsh.exe", "dsh"],
      args: ["headless", "{{prompt}}"],
      modelFlag: "",
      timeoutSec: 300
    }
  };
}

export function resolveAgyEffortFlag(modelName, requested) {
  const embedded = String(modelName || "").trim().match(/-(low|medium|high|xhigh|max)$/i);
  if (!embedded) {
    return { passEffort: true, effectiveEffort: requested || "medium", note: null };
  }
  const bakedLevel = embedded[1].toLowerCase();
  const wantedLevel = requested ? String(requested).toLowerCase() : null;
  const mismatch = wantedLevel && wantedLevel !== bakedLevel;
  return {
    passEffort: false,
    effectiveEffort: bakedLevel,
    note: mismatch
      ? `Skipped --effort=${wantedLevel} since model "${modelName}" already sets "${bakedLevel}".`
      : null
  };
}

export function detectGeminiCliAuth(cfg, userHome) {
  const modeRaw = String(cfg?.geminiCliAuthMode || process.env.GEMINI_CLI_AUTH_MODE || "auto").trim().toLowerCase();
  const mode = ["auto", "oauth", "api_key"].includes(modeRaw) ? modeRaw : "auto";
  const credsFile = userHome ? path.join(userHome, ".gemini", "oauth_creds.json") : "";
  const prefsFile = userHome ? path.join(userHome, ".gemini", "settings.json") : "";
  const hasOauthCreds = Boolean(credsFile) && fs.existsSync(credsFile);

  let selectedType = "";
  if (prefsFile && fs.existsSync(prefsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsFile, "utf8").replace(/^\uFEFF/, ""));
      selectedType = String(parsed?.security?.auth?.selectedType || "").trim().toLowerCase();
    } catch {}
  }

  const cliSpecificKey = String(cfg?.geminiCliApiKey || process.env.GEMINI_CLI_API_KEY || "").trim();
  const sharedKey = String(cfg?.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
  const effectiveKey = cliSpecificKey || sharedKey;

  if (mode === "oauth") {
    return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
  }
  if (mode === "api_key") {
    if (!effectiveKey) {
      return {
        ok: false,
        authMode: "api_key",
        error: "geminiCliAuthMode is set to 'api_key', but no GEMINI_CLI_API_KEY or GEMINI_API_KEY was found."
      };
    }
    return { ok: true, authMode: "api_key", apiKey: effectiveKey, hasOauthCreds, selectedType };
  }

  if (selectedType === "oauth-personal" || (hasOauthCreds && !cliSpecificKey && selectedType !== "gemini-api-key")) {
    return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
  }
  if (effectiveKey) {
    return { ok: true, authMode: "api_key", apiKey: effectiveKey, hasOauthCreds, selectedType };
  }
  if (hasOauthCreds) {
    return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
  }

  return {
    ok: false,
    authMode: "none",
    error: "Gemini CLI requires Google OAuth (~/.gemini/oauth_creds.json) or GEMINI_CLI_API_KEY / GEMINI_API_KEY."
  };
}

/** 仅展开配置模板本身的占位符，用户输入中的模板示例和替换符按原文传给 CLI。 */
export function interpolateTemplateArgs(templates, { prompt, cwd, model, modelFlag, extraArgs = [] }) {
  let promptInserted = false;
  let modelInserted = false;
  const result = [];
  const values = { prompt, cwd, model };

  for (const raw of templates) {
    const token = String(raw);
    // 未选择模型时省略模型参数，同时确保被省略的参数不吞掉任务正文。
    if (!model && token.includes("{{model}}")) { continue; }
    promptInserted ||= token.includes("{{prompt}}");
    modelInserted ||= token.includes("{{model}}");
    result.push(token.replace(/\{\{(prompt|cwd|model)\}\}/g, (_, key) => values[key]));
  }

  if (model && modelFlag && !modelInserted) result.push(modelFlag, model);
  if (Array.isArray(extraArgs) && extraArgs.length > 0) result.push(...extraArgs.map(String));
  if (!promptInserted) result.push(prompt);
  return result;
}

/** 统一解析内置和自定义 Agent 的启用状态、命令模板及受管任务。 */
export class AgentDispatcher {
  constructor({
    userHome,
    localAppData,
    defaultWorkspace,
    defaultAgyBin,
    defaultGeminiBin,
    readConfig,
    resolveAllowedPath,
    locator,
    taskRunner
  }) {
    this.userHome = userHome;
    this.localAppData = localAppData;
    this.defaultWorkspace = defaultWorkspace;
    this.defaultAgyBin = defaultAgyBin;
    this.defaultGeminiBin = defaultGeminiBin;
    this.readConfig = readConfig;
    this.resolveAllowedPath = resolveAllowedPath;
    this.locator = locator;
    this.taskRunner = taskRunner;
    this.presets = createBuiltinAgentSpecs(localAppData);
  }

  /** 专用入口和通用派发共用同一开关，只有不含 agents 的旧配置才继承预设。 */
  isBuiltinEnabled(agentId, liveCfg) {
    const enabled = liveCfg.agents?.[agentId]?.enabled;
    return Object.hasOwn(liveCfg, "agents") ? enabled === true : Boolean(this.presets[agentId]?.defaultEnabledLegacy);
  }

  /** 按本地配置和可执行文件探测结果构建当前 Agent 清单。 */
  buildRegistry() {
    const liveCfg = this.readConfig();
    const configured = (liveCfg.agents && typeof liveCfg.agents === "object" && !Array.isArray(liveCfg.agents))
      ? liveCfg.agents
      : {};
    const entries = {};

    for (const [agentId, spec] of Object.entries(this.presets)) {
      const override = configured[agentId] && typeof configured[agentId] === "object" ? configured[agentId] : {};
      const legacyBin = agentId === "agy"
        ? (liveCfg.agyPath || this.defaultAgyBin)
        : (agentId === "gemini" ? (liveCfg.geminiCliPath || this.defaultGeminiBin) : "");
      const cmdHint = String(override.command || legacyBin || "").trim();
      const searchList = cmdHint
        ? [cmdHint, ...spec.commandCandidates.filter((item) => item !== cmdHint)]
        : spec.commandCandidates;

      let resolvedCommand = null;
      for (const candidate of searchList) {
        const hit = this.locator.locate(candidate);
        if (hit) {
          resolvedCommand = hit;
          break;
        }
      }
      if (!resolvedCommand && Array.isArray(spec.globCandidates)) {
        resolvedCommand = this.locator.resolveNewestGlob(spec.globCandidates);
      }

      const enabled = this.isBuiltinEnabled(agentId, liveCfg);
      const fallbackModel = agentId === "agy"
        ? (liveCfg.agyStandardModel || "")
        : (agentId === "gemini" ? (liveCfg.geminiCliDefaultModel || "") : "");

      entries[agentId] = {
        id: agentId,
        custom: false,
        enabled,
        installed: Boolean(resolvedCommand),
        label: String(override.label || spec.label),
        description: String(override.description || spec.description),
        command: cmdHint || spec.commandCandidates[0],
        resolvedCommand,
        builtinRunner: Array.isArray(override.args) ? null : (spec.builtinRunner || null),
        args: Array.isArray(override.args) ? override.args.map(String) : (spec.args ? [...spec.args] : []),
        modelFlag: typeof override.modelFlag === "string" ? override.modelFlag : (spec.modelFlag || ""),
        defaultModel: String(override.defaultModel ?? fallbackModel).trim(),
        extraArgs: Array.isArray(override.extraArgs) ? override.extraArgs.map(String) : [],
        allowExtraArgs: Boolean(override.allowExtraArgs),
        env: override.env && typeof override.env === "object" ? override.env : {},
        stripEnv: Array.isArray(override.stripEnv) ? override.stripEnv.map(String) : [],
        injectProxy: override.injectProxy !== false,
        timeoutSec: Number(override.timeoutSec) > 0 ? Number(override.timeoutSec) : (spec.timeoutSec || 300)
      };
    }

    for (const [rawId, rawSpec] of Object.entries(configured)) {
      if (entries[rawId] || !rawSpec || typeof rawSpec !== "object") continue;
      const safeId = String(rawId).trim();
      if (!/^[a-zA-Z0-9._-]{1,40}$/.test(safeId)) continue;

      const cmdHint = String(rawSpec.command || "").trim();
      const resolvedCommand = cmdHint ? this.locator.locate(cmdHint) : null;
      entries[safeId] = {
        id: safeId,
        custom: true,
        enabled: rawSpec.enabled !== false,
        installed: Boolean(resolvedCommand),
        label: String(rawSpec.label || safeId),
        description: String(rawSpec.description || "Custom local CLI agent."),
        command: cmdHint,
        resolvedCommand,
        builtinRunner: null,
        args: Array.isArray(rawSpec.args) ? rawSpec.args.map(String) : ["{{prompt}}"],
        modelFlag: typeof rawSpec.modelFlag === "string" ? rawSpec.modelFlag : "",
        defaultModel: String(rawSpec.defaultModel || "").trim(),
        extraArgs: Array.isArray(rawSpec.extraArgs) ? rawSpec.extraArgs.map(String) : [],
        allowExtraArgs: Boolean(rawSpec.allowExtraArgs),
        env: rawSpec.env && typeof rawSpec.env === "object" ? rawSpec.env : {},
        stripEnv: Array.isArray(rawSpec.stripEnv) ? rawSpec.stripEnv.map(String) : [],
        injectProxy: rawSpec.injectProxy !== false,
        timeoutSec: Number(rawSpec.timeoutSec) > 0 ? Number(rawSpec.timeoutSec) : 300
      };
    }

    return { liveCfg, entries };
  }

  scanLocalSkills(liveCfg) {
    const cfg = liveCfg || this.readConfig();
    const roots = new Set();
    if (Array.isArray(cfg.skillDirs)) {
      for (const item of cfg.skillDirs) {
        if (item) roots.add(path.resolve(String(item)));
      }
    }

    if (this.userHome) {
      const standardRel = [
        [".agents", "skills"],
        [".claude", "skills"],
        [".codex", "skills"],
        [".dsh", "skills"],
        [".gemini", "skills"],
        [".gemini", "antigravity", "skills"]
      ];
      for (const segs of standardRel) roots.add(path.join(this.userHome, ...segs));

      const pluginsDir = path.join(this.userHome, ".gemini", "config", "plugins");
      try {
        for (const item of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
          if (item.isDirectory()) roots.add(path.join(pluginsDir, item.name, "skills"));
        }
      } catch {}
    }

    const catalog = [];
    const visited = new Set();

    for (const root of roots) {
      let children;
      try {
        children = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of children) {
        if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
        const folder = path.join(root, entry.name);
        if (entry.isSymbolicLink()) {
          try { if (!fs.statSync(folder).isDirectory()) continue; } catch { continue; }
        }

        const docPath = path.join(folder, "SKILL.md");
        if (!fs.existsSync(docPath)) continue;

        let canonicalKey = docPath.toLowerCase();
        try { canonicalKey = fs.realpathSync(docPath).toLowerCase(); } catch {}
        if (visited.has(canonicalKey)) continue;
        visited.add(canonicalKey);

        const meta = this.parseSkillHeader(docPath, entry.name);
        catalog.push({ name: meta.name, description: meta.description.slice(0, 240), source: root, path: docPath });
      }
    }
    return catalog;
  }

  parseSkillHeader(docPath, fallbackName) {
    let name = fallbackName;
    let description = "";
    try {
      const snippet = fs.readFileSync(docPath, "utf8").replace(/^\uFEFF/, "").slice(0, 4000);
      const block = snippet.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
      if (!block) return { name, description };

      const nameHit = block[1].match(/^name:\s*(.+)$/m);
      if (nameHit) name = nameHit[1].trim().replace(/^["']|["']$/g, "");

      const rows = block[1].split(/\r?\n/);
      const descIdx = rows.findIndex((row) => /^description:/.test(row));
      if (descIdx >= 0) {
        const parts = [rows[descIdx].replace(/^description:\s*(>-?|\|-?)?\s*/, "")];
        for (let i = descIdx + 1; i < rows.length && /^\s+/.test(rows[i]); i += 1) {
          parts.push(rows[i].trim());
        }
        description = parts.join(" ").replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
      }
    } catch {}
    return { name, description };
  }

  async runAntigravity({
    prompt,
    workspaceDir,
    tier = "standard",
    model,
    mode,
    effort,
    fullPermissions = true,
    conversationId,
    timeoutSec = 600,
    liveCfg = this.readConfig(),
    agyBinOverride = "",
    envOverride = null
  }) {
    const targetDir = this.resolveAllowedPath(workspaceDir || this.defaultWorkspace);
    const tierDefault = tier === "heavy" ? (liveCfg.agyHeavyModel || "") : (liveCfg.agyStandardModel || "");
    const chosenModel = (model && model.trim()) || (tierDefault && tierDefault.trim()) || "";
    const sandboxReady = supportsWinSandboxMode();
    const requestedMode = mode || (sandboxReady ? "auto" : "accept-edits");
    const finalMode = requestedMode === "auto" && !sandboxReady ? "accept-edits" : requestedMode;
    const modeNote = requestedMode === "auto" && !sandboxReady
      ? "Switched --mode auto to accept-edits because current Windows build (<26100) lacks sandbox support."
      : null;

    const effortPlan = resolveAgyEffortFlag(chosenModel, effort);
    const binHint = agyBinOverride || liveCfg.agyPath || this.defaultAgyBin;
    const executable = this.locator.locate(binHint);
    if (!executable) {
      return { content: [{ type: "text", text: `Antigravity executable not found: ${binHint}` }], isError: true };
    }

    const cliArgs = ["-p", prompt];
    if (chosenModel) cliArgs.push("--model", chosenModel);
    cliArgs.push("--mode", finalMode);
    if (effortPlan.passEffort && effortPlan.effectiveEffort) {
      cliArgs.push("--effort", effortPlan.effectiveEffort);
    }
    cliArgs.push("--output-format", "text", "--add-dir", targetDir);
    if (fullPermissions) cliArgs.push("--dangerously-skip-permissions");
    if (conversationId) cliArgs.push("--resume", conversationId);

    const proxy = await discoverProxyEndpoint();
    const customEnv = envOverride || liveCfg.agents?.agy?.env || {};
    const mergedEnv = {};
    if (proxy && !process.env.HTTPS_PROXY) mergedEnv.HTTPS_PROXY = proxy;
    if (proxy && !process.env.HTTP_PROXY) mergedEnv.HTTP_PROXY = proxy;
    for (const [k, v] of Object.entries(customEnv)) {
      if (v !== undefined && v !== null) mergedEnv[k] = String(v);
    }

    const job = this.taskRunner.spawnAsync({
      prefix: "agy",
      exe: executable,
      args: cliArgs,
      cwd: targetDir,
      label: `[${chosenModel || "default"}] ${prompt.slice(0, 90)}`,
      env: mergedEnv,
      timeoutMs: timeoutSec * 1000
    });

    const summary = {
      taskId: job.id,
      agent: "agy",
      status: "running",
      tier,
      model: chosenModel || "(agy default)",
      mode: finalMode,
      effort: effortPlan.effectiveEffort,
      effortPassedAsFlag: effortPlan.passEffort,
      ...(modeNote ? { modeNote } : {}),
      ...(effortPlan.note ? { effortNote: effortPlan.note } : {}),
      timeoutSec,
      workspaceDir: targetDir,
      tip: "Use wait_task(taskId) or get_task_status(taskId) to monitor output."
    };
    return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
  }

  async runGeminiCli({
    prompt,
    workspaceDir,
    model,
    timeoutSec = 180,
    liveCfg = this.readConfig(),
    binOverride = "",
    envOverride = null
  }) {
    const targetDir = this.resolveAllowedPath(workspaceDir || this.defaultWorkspace);
    const chosenModel = (model && model.trim()) || (liveCfg.geminiCliDefaultModel && String(liveCfg.geminiCliDefaultModel).trim()) || "";
    const auth = detectGeminiCliAuth(liveCfg, this.userHome);
    if (!auth.ok) {
      return { content: [{ type: "text", text: auth.error }], isError: true };
    }

    const binHint = binOverride || liveCfg.geminiCliPath || this.defaultGeminiBin;
    const foundBin = this.locator.locate(binHint);
    if (!foundBin) {
      return {
        content: [{ type: "text", text: `Gemini CLI not found (${binHint}). Install @google/gemini-cli or set geminiCliPath in config.json.` }],
        isError: true
      };
    }

    const target = this.locator.unwrapCmdWrapper(foundBin, [
      path.join("..", "@google", "gemini-cli", "bundle", "gemini.js"),
      path.join("node_modules", "@google", "gemini-cli", "bundle", "gemini.js")
    ]);

    const cliArgs = ["--skip-trust", "-y"];
    if (chosenModel) cliArgs.push("-m", chosenModel);
    cliArgs.push("-p", prompt);

    const proxy = await discoverProxyEndpoint();
    const envCopy = { ...process.env };
    if (proxy && !envCopy.HTTPS_PROXY) envCopy.HTTPS_PROXY = proxy;
    if (proxy && !envCopy.HTTP_PROXY) envCopy.HTTP_PROXY = proxy;
    for (const [k, v] of Object.entries(envOverride || liveCfg.agents?.gemini?.env || {})) {
      if (v !== undefined && v !== null) envCopy[k] = String(v);
    }

    const pathKey = Object.keys(envCopy).find((k) => k.toLowerCase() === "path") || "PATH";
    envCopy[pathKey] = this.locator.enrichEnvPath(envCopy[pathKey] || "");

    if (auth.authMode === "oauth") {
      delete envCopy.GEMINI_API_KEY;
      delete envCopy.GEMINI_CLI_API_KEY;
    } else if (auth.apiKey) {
      envCopy.GEMINI_API_KEY = auth.apiKey;
    }

    const job = this.taskRunner.spawnAsync({
      prefix: "gcli",
      exe: target.exe,
      args: [...target.argsPrefix, ...cliArgs],
      cwd: targetDir,
      label: `[gcli:${chosenModel || "default"}] ${prompt.slice(0, 90)}`,
      shell: false,
      env: envCopy,
      replaceEnv: true,
      timeoutMs: timeoutSec * 1000
    });

    const summary = {
      taskId: job.id,
      agent: "gemini",
      status: "running",
      authMode: auth.authMode,
      model: chosenModel || "(cli default)",
      ...(chosenModel || auth.authMode === "oauth"
        ? {}
        : { modelTip: "Configure geminiCliDefaultModel in config.json if older defaults return 404." }),
      timeoutSec,
      unwrappedMode: target.unwrapped,
      useBundle: target.unwrapped.startsWith("node"),
      workspaceDir: targetDir
    };
    return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
  }
}
