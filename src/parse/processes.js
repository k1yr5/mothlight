'use strict';

/**
 * Process list parsers.
 *
 * Pure functions: fixture text (or already-decoded JSON) in, snapshot-shaped
 * process objects out. Nothing here touches the host OS.
 *
 * Process shape (docs/SPEC.md §6):
 *   { pid, ppid, user, name, command, cpuPct, memPct, rssBytes, elapsed }
 */

function stripBom(text) {
  let out = String(text);
  while (out.length > 0 && out.charCodeAt(0) === 0xfeff) out = out.slice(1);
  return out;
}

function toText(input) {
  if (input == null) return '';
  if (Buffer.isBuffer(input)) return stripBom(input.toString('utf8'));
  return stripBom(String(input));
}

function toFiniteNumber(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Derive a short display name from a full command line: the basename of the
 * first token. Kernel threads shown as "[kthreadd]" or "[kworker/0:1]" lose
 * their brackets; trailing colons from titles like "nginx:" are trimmed.
 */
function processNameFromCommand(command) {
  const text = String(command == null ? '' : command).trim();
  if (!text) return '';
  const token = text.split(/\s+/)[0];
  if (token.length >= 2 && token[0] === '[' && token[token.length - 1] === ']') {
    return token.slice(1, -1);
  }
  const cleaned = token.replace(/\/+$/, '');
  const slash = cleaned.lastIndexOf('/');
  const base = (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).replace(/:+$/, '');
  return base || token.replace(/:+$/, '') || token;
}

// pid, ppid, user, pcpu, pmem, rss, etime, args (args may be empty; pid/ppid/user/... are numeric)
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([+-]?[\d.,]+)\s+([+-]?[\d.,]+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/;

// Width signature of the first two numeric columns. `ps` right-aligns PID and
// PPID to a fixed column across every row of one listing, so the column edges
// are identical for real rows even when values differ in length.
function columnEdges(line) {
  const m = /^(\s*\d+)(\s+)(\d+)(?=\s)/.exec(line);
  if (!m) return null;
  return `${m[1].length}:${m[1].length + m[2].length + m[3].length}`;
}

/**
 * Parse output of `ps -eo pid,ppid,user,pcpu,pmem,rss,etime,args` (with or
 * without `-r`). The header row and any separator lines are skipped. Lines
 * that do not start a new row — or that look like a row but do not line up
 * with the PID/PPID columns of the rows around them (a wrapped command whose
 * continuation happens to begin with numbers) — are treated as wrapped
 * continuations of the previous command.
 *
 * @param {string|Buffer} text
 * @returns {Array<object>}
 */
function parsePs(text) {
  const raw = toText(text);
  if (!raw.trim()) return [];

  const out = [];
  let edges = null;
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = PS_ROW.exec(line);
    const candEdges = m ? columnEdges(line) : null;
    if (m && (edges === null || candEdges === edges)) {
      edges = candEdges;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const command = (m[8] || '').trim();
      const rssKiB = Number(m[6]);
      const cpuRaw = m[4].replace(/,/g, '.');
      const memRaw = m[5].replace(/,/g, '.');
      const cpuPct = toFiniteNumber(cpuRaw, 0);
      const memPct = toFiniteNumber(memRaw, 0);
      out.push({
        pid: Number.isFinite(pid) ? pid : 0,
        ppid: Number.isFinite(ppid) ? ppid : 0,
        user: m[3],
        name: processNameFromCommand(command),
        command,
        cpuPct: cpuPct < 0 ? 0 : cpuPct,
        memPct: memPct < 0 ? 0 : memPct,
        rssBytes: (Number.isFinite(rssKiB) && rssKiB > 0 ? rssKiB : 0) * 1024,
        elapsed: m[7],
      });
      continue;
    }
    // Wrapped command line: append to the previous row's command.
    if (out.length > 0) {
      const prev = out[out.length - 1];
      const extra = line.trim();
      if (!extra) continue;
      prev.command = prev.command ? `${prev.command} ${extra}` : extra;
      if (!prev.name) prev.name = processNameFromCommand(prev.command);
    }
  }
  return out;
}

function pickField(obj, names) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(obj, name) && obj[name] !== undefined) {
      return obj[name];
    }
  }
  let lowered = null;
  for (const name of names) {
    if (!lowered) {
      lowered = {};
      for (const key of Object.keys(obj)) lowered[key.toLowerCase()] = obj[key];
    }
    const value = lowered[name.toLowerCase()];
    if (value !== undefined) return value;
  }
  return undefined;
}

function mapWindowsProcess(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rawId = pickField(obj, ['Id', 'PID', 'ProcessId']);
  const pid = toFiniteNumber(rawId, NaN);
  if (!Number.isFinite(pid)) return null;
  const rawName = pickField(obj, ['ProcessName', 'Name']);
  const name = rawName == null ? '' : String(rawName);
  const workingSet = toFiniteNumber(pickField(obj, ['WorkingSet64', 'WorkingSet']), 0);
  return {
    pid: Math.trunc(pid),
    ppid: null,
    user: null,
    name,
    command: name,
    // Get-Process CPU is accumulated CPU seconds, not a percentage: leave null.
    cpuPct: null,
    memPct: null,
    rssBytes: workingSet > 0 ? Math.round(workingSet) : 0,
    elapsed: null,
  };
}

// Recover the JSON document from output that carries stray text around it
// (banner lines, warnings, CLIXML notices). Only tried after a strict parse
// of the whole payload has failed.
function extractEmbeddedJson(text) {
  const start = text.search(/[[{]/);
  if (start < 0) return undefined;
  const close = text[start] === '[' ? ']' : '}';
  const end = text.lastIndexOf(close);
  if (end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/**
 * Parse PowerShell output from
 * `Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Json -Compress`.
 *
 * Tolerates a leading BOM, a JSON array or a single object, an empty string
 * (no processes), an already-parsed value, null CPU values, and stray text
 * surrounding an otherwise valid JSON document. Unparseable input yields [].
 *
 * @param {string|Buffer|object|Array} textOrJson
 * @returns {Array<object>}
 */
function parseWindowsProcesses(textOrJson) {
  if (textOrJson == null) return [];
  let data = textOrJson;
  if (Buffer.isBuffer(data)) data = data.toString('utf8');
  if (typeof data === 'string') {
    const text = stripBom(data).trim();
    if (!text) return [];
    try {
      data = JSON.parse(text);
    } catch {
      const recovered = extractEmbeddedJson(text);
      if (recovered === undefined) return [];
      data = recovered;
    }
  }
  if (data == null) return [];
  const list = Array.isArray(data) ? data : [data];
  const out = [];
  for (const item of list) {
    const mapped = mapWindowsProcess(item);
    if (mapped) out.push(mapped);
  }
  return out;
}

// Image Name, PID, Session Name, Session#, Mem Usage. Memory is printed with
// locale-specific grouping: "12,345 K" (en-US), "40.536 K" (de/tr/es),
// "40'536 K" (de-CH/it-CH), "12 345 K" or narrow/no-break spaces. No-break
// space variants are normalised to plain spaces and typographic apostrophes
// to "'" before matching, and the unit accepts the Cyrillic K/KB spellings
// some localized builds print. Builds that cannot read a working set print
// "N/A"; such rows are kept with rssBytes 0.
const TASKLIST_ROW =
  /^\s*(.+?)\s+(\d+)\s+(.+?)\s+(\d+)\s+(?:N\/A(?:\s*(?:K|\u041A)\s*[B\u0411\u0431]?)?|([\d.,'\s]+?)\s*(?:K|\u041A)\s*[B\u0411\u0431]?)\s*$/i;

function normalizeTasklistText(input) {
  return toText(input)
    .replace(/[\u00A0\u2007\u202F\u2009]/g, ' ')
    .replace(/[\u2018\u2019\u02BC]/g, "'");
}

/**
 * Parse the default table output of Windows `tasklist` as a fallback source
 * of process names, pids and resident memory. CPU and memory percentages are
 * not available from tasklist and stay null.
 *
 * @param {string|Buffer} text
 * @returns {Array<object>}
 */
function parseTasklist(text) {
  const raw = normalizeTasklistText(text);
  if (!raw.trim()) return [];
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = TASKLIST_ROW.exec(line);
    if (!m) continue;
    const pid = toFiniteNumber(m[2], NaN);
    if (!Number.isFinite(pid)) continue;
    const image = m[1].trim();
    const memDigits = m[5] == null ? '' : m[5].replace(/[^\d]/g, '');
    const memKiB = toFiniteNumber(memDigits, 0);
    out.push({
      pid: Math.trunc(pid),
      ppid: null,
      user: null,
      name: image,
      command: image,
      cpuPct: null,
      memPct: null,
      rssBytes: memKiB > 0 ? memKiB * 1024 : 0,
      elapsed: null,
    });
  }
  return out;
}

module.exports = {
  parsePs,
  parseWindowsProcesses,
  parseTasklist,
  processNameFromCommand,
};
