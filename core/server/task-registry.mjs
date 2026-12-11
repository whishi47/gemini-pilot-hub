// Gemini Pilot Hub - 异步任务注册表、进程树管理与受控同步执行器
// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkPidAlive, killProcessHierarchy, wrapBatchInvocation } from "./process-utils.mjs";

const TASK_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const SPILL_CAP_BYTES = 50 * 1024 * 1024;

export function sliceIncrementalTail(tailText, totalWritten, cursorOffset) {
  const safeTail = tailText || "";
  const total = typeof totalWritten === "number" ? totalWritten : safeTail.length;
  const windowOrigin = Math.max(0, total - safeTail.length);
  const requested = Math.max(0, Number(cursorOffset) || 0);

  if (requested <= 0) {
    return { text: safeTail, nextOffset: total, droppedBeforeTail: false };
  }
  if (requested >= total) {
    return { text: "", nextOffset: total, droppedBeforeTail: false };
  }
  if (requested < windowOrigin) {
    return { text: safeTail, nextOffset: total, droppedBeforeTail: true };
  }
  return { text: safeTail.slice(requested - windowOrigin), nextOffset: total, droppedBeforeTail: false };
}

export class TaskRegistry {
  constructor({ tasksDir, spillDir, getMaxOutputChars, maxCached = 200 }) {
    this.tasksDir = tasksDir;
    this.spillDir = spillDir;
    this.getMaxOutputChars = getMaxOutputChars;
    this.limit = maxCached;

    this.records = new Map();
    this.processes = new Map();
    this.cancels = new Map();
  }

  isValidId(taskId) {
    return typeof taskId === "string" && TASK_ID_RE.test(taskId);
  }

  filePathFor(taskId) {
    return path.join(this.tasksDir, `${taskId}.json`);
  }

  pruneCache() {
    if (this.records.size <= this.limit) return;
    for (const [id, entry] of this.records) {
      if (this.records.size <= this.limit) break;
      if (!this.processes.has(id) && !this.cancels.has(id) && entry?.status !== "running") {
        this.records.delete(id);
      }
    }
  }

  persist(record) {
    this.records.set(record.id, record);
    this.pruneCache();
    fs.writeFileSync(this.filePathFor(record.id), JSON.stringify(record, null, 2), "utf8");
  }

  markOrphanIfDead(record) {
    if (!record || record.status !== "running") return record;
    if (this.processes.has(record.id) || this.cancels.has(record.id)) return record;
    if (record.pid && checkPidAlive(record.pid)) return record;

    record.status = "orphaned";
    record.finishedAt = record.finishedAt || new Date().toISOString();
    try {
      this.persist(record);
    } catch {}
    return record;
  }

  get(taskId) {
    if (!this.isValidId(taskId)) return null;
    if (this.records.has(taskId)) {
      return this.markOrphanIfDead(this.records.get(taskId));
    }
    const jsonFile = this.filePathFor(taskId);
    if (!fs.existsSync(jsonFile)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
      this.records.set(taskId, parsed);
      this.pruneCache();
      return this.markOrphanIfDead(parsed);
    } catch {
      return null;
    }
  }

  appendStream(record, streamName, textChunk) {
    const cap = this.getMaxOutputChars() || 32000;
    const isOut = streamName === "stdout";
    const totalKey = isOut ? "stdoutTotalChars" : "stderrTotalChars";
    const tailKey = isOut ? "stdoutTail" : "stderrTail";

    record[totalKey] = (record[totalKey] || 0) + textChunk.length;
    const combined = (record[tailKey] || "") + textChunk;
    record[tailKey] = combined.length > cap ? combined.slice(-cap) : combined;
  }

  sweepOrphans() {
    let fixedCount = 0;
    try {
      for (const fileName of fs.readdirSync(this.tasksDir)) {
        if (!fileName.endsWith(".json")) continue;
        const fullPath = path.join(this.tasksDir, fileName);
        try {
          const item = JSON.parse(fs.readFileSync(fullPath, "utf8"));
          const isStale = item?.status === "running"
            && !this.processes.has(item.id)
            && !this.cancels.has(item.id)
            && !checkPidAlive(item.pid);
          if (isStale) {
            item.status = "orphaned";
            item.finishedAt = item.finishedAt || new Date().toISOString();
            fs.writeFileSync(fullPath, JSON.stringify(item, null, 2), "utf8");
            fixedCount += 1;
          }
        } catch {}
      }
    } catch {}
    return fixedCount;
  }

  spawnAsync({
    prefix,
    exe,
    args,
    cwd,
    label,
    shell = false,
    env,
    replaceEnv = false,
    timeoutMs = 0,
    allowStdin,
    onFinish
  }) {
    const taskId = `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const record = {
      id: taskId,
      status: "running",
      pid: null,
      cwd,
      label,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      stdoutTail: "",
      stderrTail: "",
      stdoutTotalChars: 0,
      stderrTotalChars: 0
    };
    this.persist(record);

    const pipeStdin = typeof allowStdin === "boolean" ? allowStdin : prefix === "sh";
    const launch = shell ? { exe, args } : wrapBatchInvocation(exe, args);
    const childEnv = replaceEnv
      ? (env || { ...process.env })
      : (env ? { ...process.env, ...env } : process.env);

    const proc = spawn(launch.exe, launch.args, {
      cwd,
      shell,
      env: childEnv,
      windowsHide: true,
      stdio: [pipeStdin ? "pipe" : "ignore", "pipe", "pipe"]
    });
    proc.stdin?.on("error", () => {});

    record.pid = proc.pid || null;
    this.processes.set(taskId, proc);
    this.persist(record);

    let watchdog = null;
    let closed = false;
    const finalize = () => {
      if (closed) return;
      closed = true;
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      this.processes.delete(taskId);
      this.cancels.delete(taskId);
      if (typeof onFinish === "function") {
        try { onFinish(record); } catch {}
      }
    };

    this.cancels.set(taskId, async () => {
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      const killed = await killProcessHierarchy(proc.pid, proc);
      finalize();
      return { pid: proc.pid || null, killed };
    });

    if (timeoutMs > 0) {
      watchdog = setTimeout(() => {
        watchdog = null;
        if (record.status !== "running") return;
        record.status = "timeout";
        record.timedOut = true;
        record.finishedAt = new Date().toISOString();
        this.appendStream(record, "stderr", `\n[Timed out after ${Math.round(timeoutMs / 1000)}s; terminating process tree]`);
        this.persist(record);
        killProcessHierarchy(proc.pid, proc).finally(finalize);
      }, timeoutMs);
      watchdog.unref?.();
    }

    proc.stdout.on("data", (buf) => this.appendStream(record, "stdout", buf.toString("utf8")));
    proc.stderr.on("data", (buf) => this.appendStream(record, "stderr", buf.toString("utf8")));

    proc.on("error", (err) => {
      if (record.status === "running") {
        record.status = "failed";
        record.finishedAt = new Date().toISOString();
      }
      this.appendStream(record, "stderr", `\nSpawn failure: ${err.message}`);
      this.persist(record);
      finalize();
    });

    proc.on("close", (code) => {
      if (record.exitCode === null) record.exitCode = code;
      if (record.status === "running") {
        record.status = code === 0 ? "done" : "failed";
        record.finishedAt = new Date().toISOString();
      }
      this.persist(record);
      finalize();
    });

    return record;
  }

  runSyncWithBudget({ exe, args, cwd, env, timeoutMs, maxOutputChars, maxStderrChars = 8000 }) {
    const launch = wrapBatchInvocation(exe, args);
    return new Promise((resolve) => {
      let done = false;
      let timedOut = false;
      let headBuf = "";
      let tailBuf = "";
      let totalOut = 0;
      let errBuf = "";
      let spillWriter = null;
      let spillFile = null;
      let spilledCount = 0;
      let timer = null;

      const headQuota = Math.max(1000, Math.floor(maxOutputChars * 0.4));
      const tailQuota = Math.max(1000, maxOutputChars - headQuota);

      const complete = (code, spawnError = null) => {
        if (done) return;
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (spawnError) {
          errBuf = `${errBuf}\nSpawn failure: ${spawnError.message}`.slice(-maxStderrChars);
        }
        if (timedOut) {
          errBuf = `${errBuf}\n[Timed out after ${Math.round(timeoutMs / 1000)}s; process tree terminated]`.slice(-maxStderrChars);
        }

        let mergedOut = headBuf + tailBuf;
        if (totalOut > maxOutputChars) {
          const skipped = Math.max(0, totalOut - headBuf.length - tailBuf.length);
          try { spillWriter?.end(); } catch {}
          const spillNote = spillFile ? `; full output saved to ${spillFile}` : "";
          mergedOut = `${headBuf}\n... [${skipped} chars omitted from middle (total ${totalOut})${spillNote}] ...\n${tailBuf}`;
        }

        resolve({
          exitCode: timedOut ? 124 : (code ?? (spawnError ? 1 : 0)),
          timedOut,
          isError: timedOut || Boolean(spawnError) || code !== 0,
          stdout: mergedOut,
          stderr: errBuf,
          ...(spillFile ? { spillPath: spillFile } : {})
        });
      };

      const proc = spawn(launch.exe, launch.args, {
        cwd,
        env: env || process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      if (timeoutMs > 0) {
        timer = setTimeout(async () => {
          if (done) return;
          timedOut = true;
          await killProcessHierarchy(proc.pid, proc);
          try {
            proc.stdout?.destroy();
            proc.stderr?.destroy();
          } catch {}
          complete(124);
        }, timeoutMs);
        timer.unref?.();
      }

      proc.stdout.on("data", (buf) => {
        const piece = buf.toString("utf8");
        totalOut += piece.length;

        if (spillWriter && spilledCount < SPILL_CAP_BYTES) {
          spillWriter.write(piece);
          spilledCount += piece.length;
        }

        if (headBuf.length < headQuota) {
          const headPart = piece.slice(0, headQuota - headBuf.length);
          headBuf += headPart;
          const tailPart = piece.slice(headPart.length);
          if (tailPart) tailBuf += tailPart;
        } else {
          tailBuf += piece;
        }

        if (headBuf.length + tailBuf.length > maxOutputChars) {
          if (!spillWriter) {
            try {
              fs.mkdirSync(this.spillDir, { recursive: true });
              spillFile = path.join(this.spillDir, `spill_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.log`);
              spillWriter = fs.createWriteStream(spillFile, { encoding: "utf8" });
              spillWriter.on("error", () => {});
              spillWriter.write(headBuf + tailBuf);
              spilledCount = headBuf.length + tailBuf.length;
            } catch {
              spillWriter = null;
              spillFile = null;
            }
          }
          tailBuf = tailBuf.slice(-tailQuota);
        }
      });

      proc.stderr.on("data", (buf) => {
        errBuf += buf.toString("utf8");
        if (errBuf.length > maxStderrChars) errBuf = errBuf.slice(-maxStderrChars);
      });

      proc.on("error", (err) => complete(1, err));
      proc.on("close", (code) => complete(code ?? 0));
    });
  }
}
