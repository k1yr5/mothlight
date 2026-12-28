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

function stripAnsi(text) {
  // CSI / OSC colour sequences that newer PowerShell hosts may write to stdout.
  return text.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '').replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, '');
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

function firstCommandToken(text) {
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, 1);
    const inner = close > 1 ? text.slice(1, close) : '';
    if (inner.trim()) return inner;
  }
  return text.split(/\s+/)[0];
}

/**
 * Derive a short display name from a full command line: the basename of the
 * first token. Kernel threads shown as "[kthreadd]" or "[kworker/0:1]" lose
 * their brackets; trailing colons from titles like "nginx:" are trimmed.
 * A quoted first token (a path containing spaces) is kept whole, so
 * `"/opt/My App/bin/app" --flag` is reported as "app".
 */
function processNameFromCommand(command) {
  const text = String(command == null ? '' : command).trim();
  if (!text) return '';
  const token = firstCommandToken(text);
  if (token.length >= 2 && token[0] === '[' && token[token.length - 1] === ']') {
    return token.slice(1, -1);
  }
  const cleaned = token.replace(/\/+$/, '');
  const slash = cleaned.lastIndexOf('/');
  const base = (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).replace(/:+$/, '');
  return base || token.replace(/:+$/, '') || token;
}

// pid, ppid, user, pcpu, pmem, rss, etime, args (args may be empty; pid/ppid/user/... are numeric).
// When a process vanishes while ps is walking /proc, procps prints "-" for the
// columns it could not read (CPU, memory, RSS, elapsed). Such a line is still a
// real row and must never be folded into the previous process's command.
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([+-]?[\d.,]+|-)\s+([+-]?[\d.,]+|-)\s+(\d+|-)\s+(\S+)(?:\s+(.*))?$/;

// Width signature of the first two numeric columns. `ps` right-aligns PID and
// PPID to a fixed column across every row of one listing, so the column edges
// are identical for real rows even when values differ in length.
function columnEdges(line) {
  const m = /^(\s*\d+)(\s+)(\d+)(?=\s)/.exec(line);
  if (!m) return null;
  return `${m[1].length}:${m[1].length + m[2].length + m[3].length}`;
}

// Column titles used by ps header rows (Linux procps and BSD/macOS spellings).
// A header can show up before the first row, and again between rows when ps is
// invoked with --headers or two listings are concatenated; it is never part of
// a command, and a repeated header resets the remembered PID/PPID column edges
// because the second listing may have different column widths.
const PS_HEADER_TOKENS = new Set([
  'PID', 'PPID', 'USER', 'UID', '%CPU', 'CPU', '%MEM', 'MEM', 'RSS', 'VSZ',
  'ELAPSED', 'TIME', 'STIME', 'START', 'STAT', 'TTY', 'COMMAND', 'CMD', 'ARGS',
]);

function isPsHeader(line) {
  const tokens = line.trim().split(/\s+/);
  if (tokens.length < 4) return false;
  const upper = tokens.map((t) => t.toUpperCase());
  if (!upper.includes('PID')) return false;
  return upper.every((t) => PS_HEADER_TOKENS.has(t));
}

/**
 * Parse output of `ps -eo pid,ppid,user,pcpu,pmem,rss,etime,args` (with or
 * without `-r`). Header rows (including repeated ones) and separator lines are
 * skipped. Rows whose numeric columns are "-" (a process that vanished while ps
 * was reading it) are kept with null percentages / elapsed and rssBytes 0.
 * Lines that do not start a new row — or that look like a row but do
 * not line up with the PID/PPID columns of the rows around them (a wrapped
 * command whose continuation happens to begin with numbers) — are treated as
 * wrapped continuations of the previous command.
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
    if (isPsHeader(line)) {
      edges = null;
      continue;
    }
    const m = PS_ROW.exec(line);
    const candEdges = m ? columnEdges(line) : null;
    if (m && (edges === null || candEdges === edges)) {
      edges = candEdges;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const command = (m[8] || '').trim();
      // A "-" placeholder means "not readable for this row": percentages and
      // elapsed become null, rssBytes 0 (byte counts stay numbers, SPEC §6).
      const cpuRaw = m[4] === '-' ? null : m[4].replace(/,/g, '.');
      const memRaw = m[5] === '-' ? null : m[5].replace(/,/g, '.');
      const rssValue = m[6] === '-' ? 0 : Number(m[6]);
      const rssKiB = Number.isFinite(rssValue) ? rssValue : 0;
      const cpuPct = cpuRaw === null ? null : toFiniteNumber(cpuRaw, 0);
      const memPct = memRaw === null ? null : toFiniteNumber(memRaw, 0);
      out.push({
        pid: Number.isFinite(pid) ? pid : 0,
        ppid: Number.isFinite(ppid) ? ppid : 0,
        user: m[3],
        name: processNameFromCommand(command),
        command,
        cpuPct: cpuPct === null ? null : Math.max(0, cpuPct),
        memPct: memPct === null ? null : Math.max(0, memPct),
        rssBytes: (rssKiB > 0 ? rssKiB : 0) * 1024,
        elapsed: m[7] === '-' ? null : m[7],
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

// BusyBox `ps -o pid,ppid,user,rss,etime,args`: the reduced column set small
// BusyBox builds support (no pcpu/pmem columns exist there). pid, ppid, user,
// rss (KiB), elapsed, args; elapsed uses BusyBox's own spellings ("9h35",
// "2d04") which are kept verbatim.
const PS_BASIC_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/;

/**
 * Parse BusyBox `ps -o pid,ppid,user,rss,etime,args` output. CPU and memory
 * percentages are not available from this column set and stay null. Like
 * parsePs, rows are matched against the PID/PPID column edges of the first row
 * (header rows reset them) and any line that does not start an aligned row —
 * for example a wrapped command whose continuation begins with numbers — is
 * appended to the previous row's command instead of becoming a phantom process.
 *
 * @param {string|Buffer} text
 * @returns {Array<object>}
 */
function parsePsBasic(text) {
  const raw = toText(text);
  if (!raw.trim()) return [];
  const out = [];
  let edges = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (isPsHeader(line)) {
      edges = null;
      continue;
    }
    const m = PS_BASIC_ROW.exec(line);
    const candEdges = m ? columnEdges(line) : null;
    if (!m || (edges !== null && candEdges !== edges)) {
      if (out.length > 0) {
        const prev = out[out.length - 1];
        const extra = line.trim();
        if (!extra) continue;
        prev.command = prev.command ? `${prev.command} ${extra}` : extra;
        if (!prev.name) prev.name = processNameFromCommand(prev.command);
      }
      continue;
    }
    edges = candEdges;
    const pid = toFiniteNumber(m[1], 0);
    const ppid = toFiniteNumber(m[2], 0);
    const command = (m[6] || '').trim();
    const rssKiB = toFiniteNumber(m[4], 0);
    out.push({
      pid: Number.isFinite(pid) ? pid : 0,
      ppid: Number.isFinite(ppid) ? ppid : 0,
      user: m[3],
      name: processNameFromCommand(command),
      command,
      cpuPct: null,
      memPct: null,
      rssBytes: (Number.isFinite(rssKiB) && rssKiB > 0 ? rssKiB : 0) * 1024,
      elapsed: m[5],
    });
  }
  return out;
}

// Minimal `ps -o pid,ppid,user,args` output (BusyBox builds without the extra
// rss/etime columns): only pid, ppid, user and the command are present.
const PS_MIN_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/;

/**
 * Parse minimal `ps -o pid,ppid,user,args` output. CPU, memory percentage,
 * RSS and elapsed time are not available from this column set: cpuPct,
 * memPct and elapsed stay null and rssBytes is 0. Columns are matched on the
 * PID/PPID edges of the first row (header rows reset them) so a wrapped
 * command line that happens to start with numbers stays part of the previous
 * command.
 *
 * @param {string|Buffer} text
 * @returns {Array<object>}
 */
function parsePsMinimal(text) {
  const raw = toText(text);
  if (!raw.trim()) return [];
  const out = [];
  let edges = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (isPsHeader(line)) {
      edges = null;
      continue;
    }
    const m = PS_MIN_ROW.exec(line);
    const candEdges = m ? columnEdges(line) : null;
    if (m && (edges === null || candEdges === edges)) {
      edges = candEdges;
      const command = (m[4] || '').trim();
      out.push({
        pid: toFiniteNumber(m[1], 0),
        ppid: toFiniteNumber(m[2], 0),
        user: m[3],
        name: processNameFromCommand(command),
        command,
        cpuPct: null,
        memPct: null,
        rssBytes: 0,
        elapsed: null,
      });
      continue;
    }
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
  const workingSetRaw = pickField(obj, ['WorkingSet64', 'WorkingSet']);
  // A real Get-Process row carries a process name or a working-set size; an
  // object with only an id/pid is some other JSON payload, not a process.
  if (rawName === undefined && workingSetRaw === undefined) return null;
  const name = rawName == null ? '' : String(rawName);
  const workingSet = toFiniteNumber(workingSetRaw, 0);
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

// During noise recovery the payload is raw PowerShell stdout, where the
// selected properties keep their exact PascalCase names. Requiring one of
// those exact fields keeps unrelated JSON objects with a numeric "id" plus a
// lowercase "name" (warning/event/config payloads printed around the listing)
// from being mistaken for a process.
function looksLikeProcessObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return (
    Object.prototype.hasOwnProperty.call(obj, 'ProcessName') ||
    Object.prototype.hasOwnProperty.call(obj, 'WorkingSet64')
  );
}

// End index of the JSON value that opens at `start`, or -1 when the brackets
// never balance (truncated document). String literals and escapes are skipped
// so braces inside command names or paths cannot close the scan early. When
// `matches` (a Map) is passed, every opener the scan reaches is recorded in it:
// its closing index when the brackets balanced, or -1 when they did not, so a
// later start inside the same text is answered without scanning again.
function scanJsonValue(text, start, matches) {
  const stack = [{ close: text[start] === '[' ? ']' : '}', pos: start }];
  let inString = false;
  let escaped = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push({ close: ch === '{' ? '}' : ']', pos: i });
    else if (ch === '}' || ch === ']') {
      const top = stack[stack.length - 1];
      if (!top || top.close !== ch) {
        if (matches) for (const open of stack) matches.set(open.pos, -1);
        return -1;
      }
      stack.pop();
      if (matches) matches.set(top.pos, i);
      if (stack.length === 0) return i;
    }
  }
  if (matches) for (const open of stack) matches.set(open.pos, -1);
  return -1;
}

// Recover JSON documents from output that carries stray text around them
// (banner lines, warnings, CLIXML notices, colour escapes). Only tried after a
// strict parse of the whole payload has failed. Candidates are scanned left to
// right: balanced non-JSON brackets such as "[WARN]" are skipped as a unit,
// prose with a stray unmatched "[" or "{" is skipped (the document after it
// still parses), and an unbalanced opener that looks like a truncated JSON
// document (an object whose next token is a quoted key, or an array followed
// by a value) ends the search so half a listing is never reported as if it
// were complete. Every balanced JSON value is returned so an unrelated object
// printed before the process listing (for example a warning payload) cannot
// hide the listing behind it.
function extractEmbeddedJsonCandidates(text) {
  // Shared across starts: a failed or balanced scan resolves every opener it
  // touched, so prose full of stray "[" (or "[" repeated thousands of times)
  // is walked once instead of rescanning the rest of the text per candidate.
  const matches = new Map();
  const values = [];
  let start = 0;
  while (start < text.length) {
    const ch = text[start];
    if (ch !== '{' && ch !== '[') {
      start += 1;
      continue;
    }
    let end = matches.get(start);
    if (end === undefined) end = scanJsonValue(text, start, matches);
    if (end < 0) {
      const next = text.slice(start + 1).trimStart()[0];
      const truncatedArray = ch === '[' && next !== undefined && /[[{"\d-]/.test(next);
      const truncatedObject = ch === '{' && next === '"';
      if (truncatedArray || truncatedObject) return values;
      start += 1;
      continue;
    }
    try {
      const value = JSON.parse(text.slice(start, end + 1));
      if (value && typeof value === 'object') values.push(value);
    } catch {
      // Not JSON (for example "[WARN]"): keep looking after this bracket pair.
    }
    start = end + 1;
  }
  return values;
}

/**
 * Parse PowerShell output from
 * `Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Json -Compress`.
 *
 * Tolerates a leading BOM, a JSON array or a single object, an empty string
 * (no processes), an already-parsed value, null CPU values, and stray text
 * surrounding an otherwise valid JSON document (including unrelated JSON
 * values in that noise before the process listing). Unparseable input yields [].
 *
 * @param {string|Buffer|object|Array} textOrJson
 * @returns {Array<object>}
 */
function parseWindowsProcesses(textOrJson) {
  if (textOrJson == null) return [];
  let data = textOrJson;
  if (Buffer.isBuffer(data)) data = data.toString('utf8');
  if (typeof data === 'string') {
    const text = stripAnsi(stripBom(data)).trim();
    if (!text) return [];
    try {
      data = JSON.parse(text);
    } catch {
      // Take the first embedded JSON value that actually contains process
      // rows. Non-process objects (log lines, configuration banners) in the
      // surrounding noise are skipped instead of ending the search.
      for (const candidate of extractEmbeddedJsonCandidates(text)) {
        const rows = mapWindowsList(candidate, { requireShape: true });
        if (rows.length > 0) return rows;
      }
      return [];
    }
  }
  return mapWindowsList(data);
}

function mapWindowsList(data, opts = {}) {
  if (data == null) return [];
  const requireShape = Boolean(opts && opts.requireShape);
  const list = Array.isArray(data) ? data : [data];
  const out = [];
  for (const item of list) {
    if (requireShape && !looksLikeProcessObject(item)) continue;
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
//
// The image name is greedy so names that contain spaces and digits (for
// example "my 2 app.exe" or "helper 64 v2.exe") keep their whole name and
// the row still resolves its real PID from the right-hand columns.
const TASKLIST_ROW =
  /^\s*(.+)\s+(\d+)\s+(\S.*?)\s+(\d+)\s+(?:N\/A(?:\s*(?:K|\u041A)\s*[B\u0411\u0431]?)?|([\d.,'\s]+?)\s*(?:K|\u041A)\s*[B\u0411\u0431]?)\s*$/i;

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
  parsePsBasic,
  parsePsMinimal,
  parseWindowsProcesses,
  parseTasklist,
  processNameFromCommand,
};
