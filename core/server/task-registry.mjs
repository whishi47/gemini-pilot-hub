// Gemini Pilot Hub - 异步任务注册表、进程树管理与受控同步执行器
// SPDX-License-Identifier: AGPL-3.0-only
import { finished } from "node:stream/promises";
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

/** 维护本机任务句柄和跨进程可读取的状态，只有持有句柄的实例可以确认清理。 */
export class TaskRegistry {
  constructor({ tasksDir, spillDir, getMaxOutputChars, currentOwner = () => undefined, maxCached = 200 }) {
    this.tasksDir = tasksDir;
    this.currentOwner = currentOwner;
    this.spillDir = spillDir;
    this.getMaxOutputChars = getMaxOutputChars;
    this.limit = maxCached;

    this.records = new Map();
    this.diskMtimes = new Map();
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
        this.diskMtimes.delete(id);
      }
    }
  }

  persist(record) {
    this.records.set(record.id, record);
    this.pruneCache();
    fs.mkdirSync(this.tasksDir, { recursive: true });
    const taskFile = this.filePathFor(record.id);
    // 单次替换避免另一进程在 JSON 尚未写完时读出空状态。
    const tmp = `${taskFile}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, taskFile);
    } finally {
      if (fs.existsSync(tmp)) { fs.unlinkSync(tmp); }
    }
    try { this.diskMtimes.set(record.id, fs.statSync(taskFile).mtimeMs); } catch {}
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
    const jsonFile = this.filePathFor(taskId);
    const cached = this.records.get(taskId) || null;
    if (!fs.existsSync(jsonFile)) return cached ? this.markOrphanIfDead(cached) : null;
    try {
      const diskStat = fs.statSync(jsonFile);
      const cachedMtime = this.diskMtimes.get(taskId) || 0;
      const shouldReload = !cached || diskStat.mtimeMs !== cachedMtime || cached.status !== "running";
      const parsed = shouldReload ? JSON.parse(fs.readFileSync(jsonFile, "utf8")) : cached;
      if (shouldReload) {
        // 旧版本可能曾将磁盘时间写入任务 JSON，读取时清掉这个内部字段避免继续污染持久格式。
        delete parsed._diskMtime;
        this.diskMtimes.set(taskId, diskStat.mtimeMs);
        this.records.set(taskId, parsed);
      }
      this.pruneCache();
      return this.markOrphanIfDead(shouldReload ? parsed : cached);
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

  /** 启动受管异步任务，返回持久化记录；超时和取消共用一次进程树清理。 */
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
      clientId: this.currentOwner(),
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
      detached: process.platform !== "win32",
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

    let cleanup = null;
    const requestCleanup = timedOut => {
      // 超时与用户取消可能同时到达，禁止第二次向同一进程发送终止请求。
      if (cleanup) { return cleanup; }
      // 已自然结束的子进程由 close 事件记录真实退出码，禁止使用旧 PID。
      if (closed || proc.exitCode !== null || proc.signalCode !== null) {
        return Promise.resolve({ pid: proc.pid, killed: false });
      }
      record.cleanupPending = true;
      this.persist(record);
      cleanup = killProcessHierarchy(proc.pid, proc, true).catch(() => false).then(killed => {
        record.cleanupPending = false;
        record.cleanupConfirmed = killed;
        // 得到退出确认后才发布终态，未确认时保留运行状态和重试句柄。
        if (killed) {
          record.status = timedOut ? "timeout" : "cancelled";
          record.finishedAt = new Date().toISOString();
          this.appendStream(record, "stderr", timedOut ? "\n[Timed out]" : "\n[Cancelled by cancel_task]");
        } else if (proc.exitCode !== null || proc.signalCode !== null) {
          // 主进程已结束但无法确认整棵进程树，不能继续使用旧句柄。
          record.status = "failed";
          record.finishedAt = new Date().toISOString();
        } else {
          this.appendStream(record, "stderr", "\n[Process cleanup not confirmed; retry available]");
        }
        this.persist(record);
        // 仅终态释放资源，存活的任务仍可接受取消请求。
        if (record.status !== "running") { finalize(); }
        return { pid: proc.pid || null, killed };
      }).finally(() => { cleanup = null; });
      return cleanup;
    };
    this.cancels.set(taskId, () => requestCleanup(false));

    if (timeoutMs > 0) {
      watchdog = setTimeout(() => {
        watchdog = null;
        if (record.status !== "running") return;
        record.timedOut = true;
        this.appendStream(record, "stderr", `\n[Timed out after ${Math.round(timeoutMs / 1000)}s; terminating process tree]`);
        void requestCleanup(true).catch(() => {
          this.appendStream(record, "stderr", "\n[Task cleanup status could not be persisted]");
        });
      }, timeoutMs);
      watchdog.unref?.();
    }

    proc.stdout.setEncoding("utf8").on("data", (text) => this.appendStream(record, "stdout", text));
    proc.stderr.setEncoding("utf8").on("data", (text) => this.appendStream(record, "stderr", text));

    proc.on("error", (err) => {
      // 终止信号发送失败也会触发 error，此时不得按启动失败释放仍存活的进程。
      if (cleanup) {
        this.appendStream(record, "stderr", "\n[Process cleanup error]");
        return;
      }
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
      // close 可能早于进程树退出确认；清理期间由统一回调发布最终状态。
      if (cleanup) { return; }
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
      let flush;
      let cleanup;
      let spillTruncated = false;
      let spillFile = null;
      let spilledCount = 0;
      let timer = null;

      const headQuota = Math.max(1000, Math.floor(maxOutputChars * 0.4));
      const tailQuota = Math.max(1000, maxOutputChars - headQuota);

      const complete = async (code, spawnError = null) => {
        if (done) return;
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (spawnError) {
          errBuf = `${errBuf}\nSpawn failure: ${spawnError.message}`.slice(-maxStderrChars);
        }
        const cleaned = cleanup ? await cleanup : undefined;
        if (timedOut) {
          errBuf = `${errBuf}\n[Timed out after ${Math.round(timeoutMs / 1000)}s; cleanup confirmed: ${cleaned}]`.slice(-maxStderrChars);
        }

        let mergedOut = headBuf + tailBuf;
        if (totalOut > maxOutputChars) {
          const skipped = Math.max(0, totalOut - headBuf.length - tailBuf.length);
          spillWriter?.end();
          // 仅向客户端返回已确认刷盘的日志路径。
          if (flush && !(await flush)) { spillFile = null; errBuf += "\n日志写入失败"; }
          const spillNote = spillFile ? `; ${spillTruncated ? "partial" : "full"} output saved to ${spillFile}` : "";
          mergedOut = `${headBuf}\n... [${skipped} chars omitted from middle (total ${totalOut})${spillNote}] ...\n${tailBuf}`;
        }

        resolve({
          exitCode: timedOut ? 124 : (code ?? (spawnError ? 1 : 0)),
          timedOut,
          ...(timedOut ? { cleanupConfirmed: cleaned } : {}),
          spillTruncated,
          isError: timedOut || Boolean(spawnError) || code !== 0,
          stdout: mergedOut,
          stderr: errBuf,
          ...(spillFile ? { spillPath: spillFile } : {})
        });
      };

      const proc = spawn(launch.exe, launch.args, {
        cwd,
        env: env || process.env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      if (timeoutMs > 0) {
        timer = setTimeout(async () => {
          if (done) return;
          timedOut = true;
          cleanup = killProcessHierarchy(proc.pid, proc, true);
          await cleanup;
          try {
            proc.stdout?.destroy();
            proc.stderr?.destroy();
          } catch {}
          complete(124);
        }, timeoutMs);
        timer.unref?.();
      }

      proc.stdout.setEncoding("utf8").on("data", (piece) => {
        totalOut += piece.length;

        // 按实际 UTF-8 字节数限制临时文件，不拆分字符。
        if (spillWriter && !spillTruncated) {
          spilledCount += Buffer.byteLength(piece);
          spillTruncated = spilledCount > SPILL_CAP_BYTES;
          if (!spillTruncated) { spillWriter.write(piece); }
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
              flush = finished(spillWriter).then(() => true, () => false);
              spillWriter.write(headBuf + tailBuf);
              spilledCount = Buffer.byteLength(headBuf + tailBuf);
            } catch {
              spillWriter = null;
              spillFile = null;
            }
          }
          tailBuf = tailBuf.slice(-tailQuota);
        }
      });

      proc.stderr.setEncoding("utf8").on("data", (piece) => {
        errBuf += piece;
        if (errBuf.length > maxStderrChars) errBuf = errBuf.slice(-maxStderrChars);
      });

      proc.on("error", (err) => complete(1, err));
      proc.on("close", (code) => complete(code ?? 0));
    });
  }
}
