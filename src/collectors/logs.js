"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseLogLine } = require("../parse/logline.js");

const DEFAULT_LOG_FILES = [
  "/var/log/syslog",
  "/var/log/messages",
  "/var/log/auth.log",
  "/var/log/nginx/error.log",
  "/var/log/nginx/access.log",
];

/** Default log files that exist on this platform (none on win32). */
function defaultLogFiles(platform = process.platform, exists = fs.existsSync) {
  if (platform === "win32") return [];
  return DEFAULT_LOG_FILES.filter((p) => {
    try {
      return Boolean(exists(p));
    } catch {
      return false;
    }
  });
}

function errorText(err) {
  if (!err) return "unknown error";
  const msg = err.message || String(err);
  if (err.code && !String(msg).includes(err.code)) return `${err.code}: ${msg}`;
  return String(msg);
}

function clampInt(value, fallback, min) {
  const n = Number(value);
  if (value === undefined || value === null || value === "" || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.floor(n));
}

function normalizeFiles(files) {
  const list = Array.isArray(files) ? files : typeof files === "string" ? files.split(",") : [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const abs = path.resolve(trimmed);
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

function readRange(fd, start, length) {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, start + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

/** The window started mid-file: drop everything up to and including the first newline. */
function dropPartialFirstLine(chunk) {
  const idx = chunk.indexOf(0x0a);
  if (idx === -1) return Buffer.alloc(0);
  return chunk.subarray(idx + 1);
}

/** Decode complete newline-terminated lines; the trailing partial bytes stay in `rest`. */
function decodeLines(buf) {
  const lines = [];
  let start = 0;
  let idx;
  while ((idx = buf.indexOf(0x0a, start)) !== -1) {
    let end = idx;
    if (end > start && buf[end - 1] === 0x0d) end -= 1;
    const line = buf.toString("utf8", start, end);
    if (line.trim().length > 0) lines.push(line);
    start = idx + 1;
  }
  return { lines, rest: start >= buf.length ? Buffer.alloc(0) : buf.subarray(start) };
}

/** `capPending` keeps a prefix of at most max bytes without cutting a UTF-8 sequence in half. */
function capPending(buf, max) {
  if (buf.length <= max) return buf;
  if (max <= 0) return buf.subarray(0, 0);
  let end = max;
  let lead = end - 1;
  while (lead >= 0 && (buf[lead] & 0xc0) === 0x80 && end - lead <= 4) lead -= 1;
  if (lead >= 0) {
    const b = buf[lead];
    const need = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
    if (lead + need > end) end = lead;
  }
  return buf.subarray(0, end);
}

const FINGERPRINT_BYTES = 64;

function createLogCollector(options = {}) {
  const opts = options || {};
  const files = normalizeFiles(opts.files);
  const tailBytes = clampInt(opts.tailBytes, 65536, 0);
  const maxInitialLines = clampInt(opts.maxInitialLines, 200, 0);
  const maxPerTick = clampInt(opts.maxPerTick, 200, 0);
  // Upper bound on bytes read in a single poll (rotation/initial reads stay bounded by tailBytes).
  const maxReadBytes = clampInt(opts.maxReadBytes, 1048576, 1);
  // Upper bound on an unterminated line kept waiting for its newline.
  const maxPendingBytes = clampInt(opts.maxPendingBytes, 65536, 0);

  const sources = files.map((abs) => ({
    id: `file:${abs}`,
    name: path.basename(abs),
    path: abs,
    offset: 0,
    ino: null,
    initialized: false,
    // Set while the path is missing or not a regular file, so a file that comes back
    // (even with a recycled inode number) is read as a fresh file, not from a stale offset.
    missed: false,
    pending: Buffer.alloc(0),
    // Last FINGERPRINT_BYTES bytes before `offset`; lets the next poll notice a file that was
    // truncated and regrown past its old offset between polls (copytruncate).
    fingerprint: null,
    droppedBytes: 0,
    lineCount: 0,
    errorCount: 0,
    warnCount: 0,
    lastAt: null,
    lastError: null,
  }));

  let nextId = 1;

  function pollSource(src) {
    let st;
    try {
      st = fs.statSync(src.path, { bigint: true });
    } catch (err) {
      src.missed = true;
      src.lastError = errorText(err);
      return [];
    }
    if (!st.isFile()) {
      src.missed = true;
      src.lastError = "not a regular file";
      return [];
    }

    const size = Number(st.size);
    const ino = st.ino;
    const first = !src.initialized;
    let rotated = !first && (src.missed || size < src.offset || (src.ino !== null && ino !== src.ino));

    let fd;
    try {
      fd = fs.openSync(src.path, "r");

      // A copytruncate followed by fast regrowth can leave the file at or past the old offset
      // before the next poll. The bytes just before the offset must still be the ones read last.
      if (!first && !rotated && src.offset > 0 && src.fingerprint) {
        const fpStart = Math.max(0, src.offset - FINGERPRINT_BYTES);
        const current = readRange(fd, fpStart, src.offset - fpStart);
        if (!current.equals(src.fingerprint)) rotated = true;
      }

      let start;
      let tailRead = first || rotated;
      if (tailRead) {
        // Initial sight or a new file at the same path: bound the read by the tail window.
        start = Math.max(0, size - tailBytes);
      } else if (size - src.offset > maxReadBytes) {
        // A burst larger than one poll should read: skip the middle of the delta and keep
        // only its tail, the same way a rotation onto a big file is handled.
        const window = Math.min(tailBytes, maxReadBytes);
        start = Math.max(src.offset, size - window);
        src.droppedBytes += start - src.offset;
        tailRead = true;
      } else {
        start = src.offset;
      }

      const length = Math.max(0, size - start);
      let chunk = Buffer.alloc(0);
      let startsOnLineBoundary = false;
      if (length > 0) {
        if (tailRead && start > 0) {
          // The window may begin exactly after a newline; keep that first complete line.
          const prev = readRange(fd, start - 1, 1);
          startsOnLineBoundary = prev.length === 1 && prev[0] === 0x0a;
        }
        chunk = readRange(fd, start, length);
      }

      // Remember the bytes ending at the new offset for the next poll's rotation check.
      const nextOffset = start + chunk.length;
      if (nextOffset > 0) {
        const fpFrom = Math.max(0, nextOffset - FINGERPRINT_BYTES);
        src.fingerprint = Buffer.from(readRange(fd, fpFrom, nextOffset - fpFrom));
      } else {
        src.fingerprint = Buffer.alloc(0);
      }

      let stream;
      if (tailRead) {
        stream = start > 0 && !startsOnLineBoundary ? dropPartialFirstLine(chunk) : chunk;
      } else if (src.pending.length >= maxPendingBytes) {
        // The partial line already holds its full share: discard bytes up to its newline.
        const nl = chunk.indexOf(0x0a);
        if (nl === -1) {
          src.droppedBytes += chunk.length;
          src.offset = start + chunk.length;
          src.ino = ino;
          src.initialized = true;
          src.missed = false;
          src.lastError = null;
          return [];
        }
        src.droppedBytes += nl;
        // Keep the newline so the retained head of the line is completed and emitted.
        stream = Buffer.concat([src.pending, chunk.subarray(nl)]);
      } else if (src.pending.length > 0) {
        stream = Buffer.concat([src.pending, chunk]);
      } else {
        stream = chunk;
      }

      const { lines, rest } = decodeLines(stream);
      if (rest.length > maxPendingBytes) {
        const kept = capPending(rest, maxPendingBytes);
        src.pending = Buffer.from(kept);
        src.droppedBytes += rest.length - kept.length;
      } else {
        src.pending = rest.length > 0 ? Buffer.from(rest) : Buffer.alloc(0);
      }
      src.offset = start + chunk.length;
      src.ino = ino;
      src.initialized = true;
      src.missed = false;
      src.lastError = null;

      if (first && lines.length > maxInitialLines) {
        return lines.slice(lines.length - maxInitialLines);
      }
      return lines;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore close errors */
        }
      }
    }
  }

  function collect() {
    const candidates = [];
    for (const src of sources) {
      let raws = [];
      try {
        raws = pollSource(src);
      } catch (err) {
        src.lastError = errorText(err);
        raws = [];
      }
      for (const raw of raws) candidates.push({ src, raw });
    }

    // Keep only the newest maxPerTick lines; the read offsets have already advanced.
    const from = candidates.length > maxPerTick ? candidates.length - maxPerTick : 0;
    const newLines = [];
    for (let i = from; i < candidates.length; i++) {
      const { src, raw } = candidates[i];
      let parsed;
      try {
        parsed = parseLogLine(raw, { sourceId: src.id, sourceName: src.name });
      } catch {
        parsed = { at: null, level: "plain", text: String(raw).slice(0, 4000) };
      }
      const line = {
        id: nextId++,
        at: parsed.at || null,
        source: src.id,
        sourceName: src.name,
        level: parsed.level || "plain",
        text: parsed.text || "",
      };
      src.lineCount += 1;
      if (line.level === "error") src.errorCount += 1;
      else if (line.level === "warn") src.warnCount += 1;
      // lastAt is the newest timestamp seen so far; late or out-of-order lines never move it back.
      if (line.at && (!src.lastAt || line.at >= src.lastAt)) src.lastAt = line.at;
      newLines.push(line);
    }

    return {
      sources: sources.map((src) => ({
        id: src.id,
        name: src.name,
        kind: "file",
        path: src.path,
        lineCount: src.lineCount,
        errorCount: src.errorCount,
        warnCount: src.warnCount,
        lastAt: src.lastAt,
      })),
      newLines,
    };
  }

  return { collect };
}

module.exports = { createLogCollector, defaultLogFiles, DEFAULT_LOG_FILES };
