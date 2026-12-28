'use strict';

/**
 * System parsers (docs/SPEC.md §6 system, §7 system bullet).
 *
 * Pure functions: fixture text in, snapshot-shaped values out. Nothing here
 * touches the host OS. The collector in src/collectors/system.js feeds these
 * from /proc, df, sysfs and os.* calls.
 */

const PROC_STAT_FIELDS = [
  'user',
  'nice',
  'system',
  'idle',
  'iowait',
  'irq',
  'softirq',
  'steal',
  'guest',
  'guestNice',
];

const MEMINFO_UNITS = {
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

function stripBom(text) {
  let out = text;
  while (out.length > 0 && out.charCodeAt(0) === 0xfeff) out = out.slice(1);
  return out;
}

function toText(input) {
  if (input == null) return '';
  if (Buffer.isBuffer(input)) return stripBom(input.toString('utf8'));
  return stripBom(String(input));
}

function round1(n) {
  const r = Math.round(n * 10) / 10;
  return r === 0 ? 0 : r;
}

function clampPct(n) {
  if (!Number.isFinite(n)) return 0;
  return round1(Math.min(100, Math.max(0, n)));
}

function zeroMem() {
  return {
    totalBytes: 0,
    usedBytes: 0,
    availableBytes: 0,
    usedPct: 0,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    swapUsedPct: 0,
  };
}

/**
 * Parse /proc/meminfo into the snapshot `mem` shape.
 *
 *   { totalBytes, usedBytes (= total - available), availableBytes, usedPct,
 *     swapTotalBytes, swapUsedBytes, swapUsedPct }
 *
 * `MemAvailable` is preferred when present (kernels >= 3.14); otherwise
 * available is approximated as MemFree + Buffers + Cached. Values are
 * reported in kB by the kernel and converted to bytes here. Missing,
 * malformed or empty input yields all zeros.
 *
 * @param {string|Buffer} text
 * @returns {object}
 */
function parseMeminfo(text) {
  const raw = toText(text);
  const values = Object.create(null);
  const present = Object.create(null);

  if (raw) {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = /^([A-Za-z0-9_()]+):\s*(\d+)(?:\s*([A-Za-z]+))?$/.exec(trimmed);
      if (!m) continue;
      const unit = (m[3] || 'kB').toLowerCase();
      const mult = MEMINFO_UNITS[unit];
      if (mult === undefined) continue;
      const value = Number(m[2]);
      if (!Number.isFinite(value)) continue;
      const key = m[1].toLowerCase();
      values[key] = value * mult;
      present[key] = true;
    }
  }

  const totalBytes = values.memtotal || 0;
  let availableBytes = 0;
  if (totalBytes > 0) {
    if (present.memavailable) {
      availableBytes = values.memavailable;
    } else {
      availableBytes = (values.memfree || 0) + (values.buffers || 0) + (values.cached || 0);
    }
    availableBytes = Math.min(Math.max(availableBytes, 0), totalBytes);
  }
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPct = totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : 0;

  const swapTotalBytes = values.swaptotal || 0;
  const swapFreeBytes = Math.min(Math.max(values.swapfree || 0, 0), swapTotalBytes);
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);
  const swapUsedPct = swapTotalBytes > 0 ? round1((swapUsedBytes / swapTotalBytes) * 100) : 0;

  return {
    totalBytes,
    usedBytes,
    availableBytes,
    usedPct,
    swapTotalBytes,
    swapUsedBytes,
    swapUsedPct,
  };
}

/**
 * Parse POSIX `df -kP` output:
 *
 *   Filesystem 1024-blocks Used Available Capacity Mounted on
 *
 * Filesystem names and mount points may contain spaces, so the capacity
 * column (`NN%`) anchors the row: the four tokens before it are filesystem,
 * total, used and available; everything after it is the mount point.
 * Header lines, `df:` error lines and zero-block rows with `-` capacity are
 * skipped. BSD/macOS df wraps a long filesystem name onto its own line with
 * an indented numeric continuation line below it; those are joined back
 * together (the continuation must start with whitespace and follow the name).
 *
 * @param {string|Buffer} text
 * @returns {Array<{mount: string, fs: string, totalBytes: number, usedBytes: number, availBytes: number, usedPct: number}>}
 */
function parseDf(text) {
  const raw = toText(text);
  if (!raw.trim()) return [];
  const out = [];
  let pendingFs = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Diagnostics from df itself (`df: /mnt: Stale file handle`) are never
    // data rows, even if the message happens to contain numbers and an `NN%`
    // token; they also end any half-seen wrapped filesystem name.
    if (/^df:/.test(trimmed)) {
      pendingFs = null;
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    let capIdx = -1;
    for (let i = 0; i < tokens.length; i += 1) {
      if (/^\d+%$/.test(tokens[i])) {
        capIdx = i;
        break;
      }
    }
    const indented = /^[ \t]/.test(line);
    if (capIdx === -1) {
      // A name-only line (wrapped filesystem) is remembered for the next
      // indented continuation line; stray indented junk clears it.
      if (indented) pendingFs = null;
      else pendingFs = trimmed;
      continue;
    }
    let fsTokens = capIdx >= 4 ? tokens.slice(0, capIdx - 3) : [];
    if (capIdx === 3 && pendingFs !== null && indented) fsTokens = [pendingFs];
    pendingFs = null;
    if (fsTokens.length === 0 || capIdx < 3) continue;
    const totalRaw = tokens[capIdx - 3];
    const usedRaw = tokens[capIdx - 2];
    const availRaw = tokens[capIdx - 1];
    const mount = tokens.slice(capIdx + 1).join(' ');
    if (!mount) continue;
    if (!/^\d+$/.test(totalRaw) || !/^\d+$/.test(usedRaw) || !/^\d+$/.test(availRaw)) continue;
    const pct = parseInt(tokens[capIdx], 10);
    out.push({
      mount,
      fs: fsTokens.join(' '),
      totalBytes: Number(totalRaw) * 1024,
      usedBytes: Number(usedRaw) * 1024,
      availBytes: Number(availRaw) * 1024,
      usedPct: Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 0)),
    });
  }
  return out;
}

/**
 * Filesystem types reported by df that are memory- or image-backed and can
 * never "fill up" in a way worth warning about: devfs is a device tree,
 * squashfs and optical images are read-only and always report 100% used.
 */
const VIRTUAL_FS = new Set(['devfs', 'squashfs', 'iso9660', 'cd9660', 'udf']);
const LOOP_DEVICE = /^\/dev\/loop\d+$/;

/**
 * True when a df disk row describes real writable storage worth showing.
 * Drops zero-sized placeholders (macOS autofs `map -hosts` often prints
 * `0 0 0 100% /net`), read-only image filesystems such as snap squashfs
 * mounts (`/dev/loopN` with no space available), optical media and devfs.
 * tmpfs/overlay/zfs/btrfs rows are kept: they can genuinely fill up.
 *
 * @param {object} disk
 * @returns {boolean}
 */
function isStorageDisk(disk) {
  if (!disk || typeof disk !== 'object') return false;
  const total = Number(disk.totalBytes);
  if (!Number.isFinite(total) || total <= 0) return false;
  const fsName = typeof disk.fs === 'string' ? disk.fs.trim().toLowerCase() : '';
  if (VIRTUAL_FS.has(fsName)) return false;
  if (LOOP_DEVICE.test(fsName) && !(Number(disk.availBytes) > 0)) return false;
  return true;
}

/**
 * Keep only the rows of a parsed disk list that represent real storage.
 * Non-array input yields [].
 *
 * @param {Array<object>} disks
 * @returns {Array<object>}
 */
function filterDisks(disks) {
  return Array.isArray(disks) ? disks.filter(isStorageDisk) : [];
}

/**
 * Collapse duplicate rows for the same mounted filesystem. Containers often
 * bind-mount single files from the same device (for example /etc/hosts,
 * /etc/hostname and /etc/resolv.conf inside Docker), which df lists as
 * separate rows with identical filesystem name and counters. The first row
 * wins; rows whose filesystem, sizes or percentage differ are kept.
 * Non-array input yields [].
 *
 * @param {Array<object>} disks
 * @returns {Array<object>}
 */
function dedupeDisks(disks) {
  if (!Array.isArray(disks)) return [];
  const seen = new Set();
  const out = [];
  for (const disk of disks) {
    if (!disk || typeof disk !== 'object') continue;
    const key = JSON.stringify([disk.fs, disk.totalBytes, disk.usedBytes, disk.availBytes, disk.usedPct]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(disk);
  }
  return out;
}

/**
 * Parse /proc/stat CPU time lines: the aggregate `cpu` row and each
 * `cpuN` row. Times are USER_HZ ticks. Non-CPU rows (intr, ctxt, btime,
 * processes, ...) are ignored.
 *
 * @param {string|Buffer} text
 * @returns {{ total: object|null, cores: Array<object> }}
 */
function parseProcStat(text) {
  const raw = toText(text);
  const result = { total: null, cores: [] };
  if (!raw.trim()) return result;
  const cores = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = /^cpu(\d*)\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const nums = m[2].trim().split(/\s+/).map(Number);
    if (nums.length < 4 || nums.some((n) => !Number.isFinite(n))) continue;
    const entry = {};
    for (let i = 0; i < PROC_STAT_FIELDS.length; i += 1) {
      entry[PROC_STAT_FIELDS[i]] = i < nums.length ? nums[i] : 0;
    }
    if (m[1] === '') {
      if (result.total === null) result.total = entry;
    } else {
      cores.push({ index: Number(m[1]), entry });
    }
  }
  cores.sort((a, b) => a.index - b.index);
  result.cores = cores.map((c) => c.entry);
  return result;
}

/**
 * Convert one thermal reading to degrees Celsius. Linux thermal zones report
 * millidegrees (45000 -> 45); readings that already are in degrees (<= 1000
 * in magnitude) pass through. Returns null for empty, non-numeric or
 * non-finite input.
 *
 * @param {string|number|Buffer|null|undefined} value
 * @returns {number|null}
 */
function readingToCelsius(value) {
  let raw;
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    raw = value;
  } else if (Buffer.isBuffer(value)) {
    const s = value.toString('utf8').trim();
    if (!s) return null;
    raw = Number(s);
  } else if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    raw = Number(s);
  } else {
    return null;
  }
  if (!Number.isFinite(raw)) return null;
  const celsius = Math.abs(raw) > 1000 ? raw / 1000 : raw;
  return round1(celsius);
}

/**
 * Parse thermal zone readings.
 *
 *  - A raw reading (string, Buffer or number, e.g. the contents of
 *    /sys/class/thermal/thermal_zone0/temp) returns a single number|null.
 *  - An array of entries returns [{ label, celsius }], dropping entries
 *    whose reading is unusable. Entries may be shaped
 *    { label, temp|value|text|raw|celsius } or [label, reading].
 *
 * @param {*} input
 * @returns {number|null|Array<{label: string, celsius: number}>}
 */
function parseThermal(input) {
  if (Array.isArray(input)) {
    const out = [];
    for (const item of input) {
      if (item === null || item === undefined) continue;
      let label = '';
      let celsius = null;
      if (Array.isArray(item)) {
        label = item[0] === null || item[0] === undefined ? '' : String(item[0]);
        celsius = readingToCelsius(item[1]);
      } else if (typeof item === 'object' && !Buffer.isBuffer(item)) {
        label = item.label === null || item.label === undefined ? '' : String(item.label);
        if (item.temp !== undefined) celsius = readingToCelsius(item.temp);
        else if (item.value !== undefined) celsius = readingToCelsius(item.value);
        else if (item.text !== undefined) celsius = readingToCelsius(item.text);
        else if (item.raw !== undefined) celsius = readingToCelsius(item.raw);
        else if (item.celsius !== undefined && Number.isFinite(Number(item.celsius))) {
          celsius = round1(Number(item.celsius));
        }
      }
      if (celsius !== null) out.push({ label, celsius });
    }
    return out;
  }
  if (input && typeof input === 'object' && !Buffer.isBuffer(input)) {
    if (input.temp !== undefined) return readingToCelsius(input.temp);
    if (input.value !== undefined) return readingToCelsius(input.value);
    if (input.text !== undefined) return readingToCelsius(input.text);
    if (input.raw !== undefined) return readingToCelsius(input.raw);
    if (input.celsius !== undefined) return readingToCelsius(input.celsius);
    return null;
  }
  return readingToCelsius(input);
}

module.exports = {
  parseMeminfo,
  parseDf,
  filterDisks,
  dedupeDisks,
  isStorageDisk,
  parseProcStat,
  parseThermal,
  zeroMem,
  round1,
  clampPct,
};
