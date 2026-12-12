// Gemini Pilot Hub - 本地 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";

const DEFAULT_RETENTION_DAYS = 14;
const ERROR_LINE_RE = /\b(ERR|WRN|FATAL|ERROR|WARN|EADDRINUSE|ECONNREFUSED|ETIMEDOUT|Uncaught|Unhandled)\b|Lost connection|Failed to|failed to|could not|Initiating beginShutdown|stopped \(|Restarting in|Reconnecting in|Access denied|spawn error/i;

function pad2(n) {
  return String(n).padStart(2, "0");
}

function pad3(n) {
  return String(n).padStart(3, "0");
}

export function formatDayStamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatTimeStamp(d = new Date()) {
  return `${formatDayStamp(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

export function startDailyLogger(dataDir, { retentionDays = DEFAULT_RETENTION_DAYS, silentConsole = false, maskText = null } = {}) {
  const logsDir = path.join(dataDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  let lastPruneDate = "";

  function pruneOldLogs(todayStr) {
    if (lastPruneDate === todayStr) return;
    lastPruneDate = todayStr;
    try {
      const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(logsDir)) {
        if (!/^(daemon|errors)-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
        const full = path.join(logsDir, name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) fs.unlinkSync(full);
        } catch {}
      }
    } catch {}
  }

  function appendLine(filePath, line) {
    try {
      fs.appendFileSync(filePath, line + "\n", "utf8");
    } catch {}
  }

  function write(level, source, message, { toErrorFile = false, mirrorConsole = true } = {}) {
    const now = new Date();
    const day = formatDayStamp(now);
    pruneOldLogs(day);

    const rawText = String(message ?? "").replace(/\r?\n$/, "");
    const text = typeof maskText === "function" ? maskText(rawText) : rawText;
    if (!text) return;

    const line = `[${formatTimeStamp(now)}] [${level}] [${source}] ${text}`;
    appendLine(path.join(logsDir, `daemon-${day}.log`), line);

    const isErr = toErrorFile || level === "ERROR" || level === "WARN" || ERROR_LINE_RE.test(text);
    if (isErr) {
      appendLine(path.join(logsDir, `errors-${day}.log`), line);
    }

    if (mirrorConsole && !silentConsole) {
      if (level === "ERROR" || level === "WARN") {
        process.stderr.write(line + "\n");
      } else {
        process.stdout.write(line + "\n");
      }
    }
  }

  function createStreamForwarder(source, defaultLevel = "INFO") {
    let carry = "";
    return {
      push(chunk) {
        const str = carry + chunk.toString("utf8");
        const parts = str.split(/\r?\n/);
        carry = parts.pop() ?? "";
        for (const rawLine of parts) {
          const trimmed = rawLine.trimEnd();
          if (!trimmed) continue;
          let level = defaultLevel;
          if (/\b(ERR|FATAL)\b|Uncaught|EADDRINUSE|Initiating beginShutdown/i.test(trimmed)) {
            level = "ERROR";
          } else if (/\bWRN\b|Lost connection|Retrying connection|Restarting in|Reconnecting in/i.test(trimmed)) {
            level = "WARN";
          }
          write(level, source, trimmed);
        }
      },
      flush() {
        const trimmed = carry.trimEnd();
        carry = "";
        if (trimmed) write(defaultLevel, source, trimmed);
      }
    };
  }

  return {
    logsDir,
    info: (source, msg) => write("INFO", source, msg),
    warn: (source, msg) => write("WARN", source, msg, { toErrorFile: true }),
    error: (source, msg) => write("ERROR", source, msg, { toErrorFile: true }),
    logEvent: (level, source, msg) => write(level, source, msg, { mirrorConsole: false }),
    logJson: (level, source, payload, { toErrorFile = false } = {}) => write(level, source, JSON.stringify(payload), { toErrorFile, mirrorConsole: false }),
    createStreamForwarder
  };
}
