// Gemini Pilot Hub - 大文件安全行范围与尾部行读取器
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";

const STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_SCAN_LIMIT_BYTES = 16 * 1024 * 1024;

/** 按实际读取的字节数提取尾部非空行，避免并发截短日志时返回缓冲区尾部数据。 */
export function sliceTailLines(filePath, lineCount, maxTailBytes = 512 * 1024) {
  const info = fs.statSync(filePath);
  if (info.size === 0) return [];

  const byteLen = Math.min(info.size, maxTailBytes);
  const offset = info.size - byteLen;
  const buffer = Buffer.allocUnsafe(byteLen);
  const fd = fs.openSync(filePath, "r");
  let bytesRead;
  try {
    bytesRead = fs.readSync(fd, buffer, 0, byteLen, offset);
  } finally {
    fs.closeSync(fd);
  }

  let content = buffer.toString("utf8", 0, bytesRead);
  if (offset > 0) {
    const nlPos = content.indexOf("\n");
    if (nlPos >= 0) content = content.slice(nlPos + 1);
  }
  return content.trim().split(/\r?\n/).filter(Boolean).slice(-lineCount);
}

export function extractFileLineSlice(filePath, fromLine, toLine, directReadCap = 10 * 1024 * 1024) {
  const info = fs.statSync(filePath);
  if (!info.isFile()) {
    throw new Error(`Target is not a regular file: ${filePath}`);
  }

  // 禁止倒序区间被静默扩为一行。
  const valid = Number.isSafeInteger(fromLine) && Number.isSafeInteger(toLine);
  if (!valid || fromLine < 1 || toLine < fromLine) {
    throw new Error("行范围无效，请检查起止行号");
  }
  const first = fromLine;
  if (info.size <= directReadCap) {
    const rows = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    const last = Math.min(rows.length, Math.max(first, toLine));
    return {
      startLine: first,
      endLine: last,
      totalLines: rows.length,
      totalLinesExact: true,
      lines: rows.slice(first - 1, last)
    };
  }

  const last = Math.max(first, toLine);
  const output = [];
  const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let cursor = 0;
  let currentLine = 1;
  let carry = "";
  const decoder = new TextDecoder();
  let scanCapped = false;

  const fd = fs.openSync(filePath, "r");
  try {
    while (cursor < info.size && currentLine <= last) {
      if (cursor >= MAX_SCAN_LIMIT_BYTES) {
        scanCapped = true;
        break;
      }
      const bytesRead = fs.readSync(fd, chunkBuf, 0, Math.min(STREAM_CHUNK_BYTES, info.size - cursor), cursor);
      if (bytesRead <= 0) break;
      cursor += bytesRead;

      const segments = (carry + decoder.decode(chunkBuf.subarray(0, bytesRead), { stream: cursor < info.size })).split(/\r?\n/);
      carry = segments.pop() || "";
      for (const row of segments) {
        if (currentLine >= first && currentLine <= last) output.push(row);
        currentLine += 1;
        if (currentLine > last) break;
      }
    }
    if (!scanCapped && cursor >= info.size && carry.length > 0 && currentLine >= first && currentLine <= last) {
      output.push(carry);
      currentLine += 1;
    }
  } finally {
    fs.closeSync(fd);
  }

  const sizeMb = (info.size / (1024 * 1024)).toFixed(1);
  return {
    startLine: first,
    endLine: Math.min(last, first + Math.max(0, output.length - 1)),
    totalLines: scanCapped ? `>${currentLine - 1} (file ${sizeMb}MB; scan capped at 16MB)` : currentLine - 1,
    totalLinesExact: false,
    lines: output
  };
}
