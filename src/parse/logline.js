"use strict";

const MAX_TEXT = 4000;
const DAY_MS = 86400000;

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

const LEVEL_ALIASES = new Map(Object.entries({
  err: "error", error: "error", fatal: "error", panic: "error", crit: "error",
  critical: "error", emerg: "error", emergency: "error", alert: "error", severe: "error",
  warn: "warn", warning: "warn", wrn: "warn",
  info: "info", notice: "info", informational: "info",
  debug: "debug", trace: "debug", dbg: "debug", verbose: "debug", fine: "debug",
}));

const SEVERITY = { plain: 0, debug: 1, info: 2, warn: 3, error: 4 };

const ERROR_RE = /\b(?:err|errors?|fatal|panic(?:ked|s)?|exceptions?|tracebacks?|stack\s*traces?|refused|fail(?:s|ed|ing|ures?)?|critical|crit|emerg|uncaught|unhandled|segfaults?|econnrefused|econnreset|timeouts?|timed\s+out)\b/i;
const WARN_RE = /\b(?:warn(?:ing)?s?|deprecated)\b/i;
const DEBUG_RE = /\b(?:debug|trace|verbose)\b/i;
const INFO_RE = /\b(?:info|notice)\b/i;
// "no errors", "0 warnings", "no exceptions", ... should not trip the keyword rules.
const NEGATED_RE = /\b(?:no|zero|0|without)\s+(?:errors?|warnings?|failures?|exceptions?|tracebacks?|timeouts?|problems?|issues?)\b/gi;
// Structured zero counts such as "errors=0", "errors: 0", "warnings=0", "error_count: 0" are just as quiet.
const ZERO_COUNT_RE = /\b(?:errors?|warnings?|failures?|exceptions?|tracebacks?|timeouts?|problems?|issues?|fatals?|panics?)(?:_?(?:count|total|num))?\s*[:=]\s*(?:0|none)\b/gi;
// A level token that opens the line ("INFO ...", "[debug] ...") breaks debug-vs-info ties.
const LEADING_DEBUG_RE = /^\s*\[?(?:debug|dbg|trace|verbose)(?:\]|\b)/i;
const LEADING_INFO_RE = /^\s*\[?(?:info|notice)(?:\]|\b)/i;

const TIME_KEYS = ["time", "ts", "timestamp", "@timestamp"];
const LEVEL_KEYS = ["level", "severity", "lvl", "levelname", "log.level", "priority"];
const MSG_KEYS = ["msg", "message", "log", "text"];
// Numeric HTTP status fields written by access-log style JSON (nginx, caddy, ...).
const STATUS_KEYS = ["status", "status_code", "statusCode", "response_status", "responseStatus", "http_status", "httpStatus"];
const RESERVED_KEYS = new Set([...TIME_KEYS, ...LEVEL_KEYS, ...MSG_KEYS]);

const ISO_LOCAL_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;
const CALENDAR_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/;

// 2026/12/28 04:12:03 [error] 1234#0: *5 message   (also ISO flavoured variants)
const NGINX_ERROR_RE = /^(\d{4}[\/-]\d{2}[\/-]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\s?(?:Z|[+-]\d{2}:?\d{2}))?)\s+\[([A-Za-z]+)\](?:\s|$)/;

// 1.2.3.4 - - [28/Dec/2026:04:12:03 +0000] "GET /x HTTP/1.1" 502 157 "-" "curl/8.0"
// Also accepts a vhost prefix (Apache vhost_combined): shop.example:443 1.2.3.4 - - [...]
const ACCESS_RE = /^(?:\S+\s+)?\S+\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"((?:[^"\\]|\\.)*)"\s+(\d{3})(?:\s|$)/;
const ACCESS_TIME_RE = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}:\d{2}:\d{2})(?:\s+([+-]\d{4}))?$/;

// Dec 28 04:12:03 host unit[pid]: msg   (optional <PRI> prefix is stripped first)
const BSD_SYSLOG_RE = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\S+)\s+(.*)$/;
// 1 2026-12-28T04:12:03.123456+00:00 host app 1234 ID47 - msg
const RFC5424_RE = /^\d{1,2}\s+(\d{4}-\d{2}-\d{2}T\S+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(.*)$/;
// [Mon Dec 28 04:12:03.123456 2026] [core:error] [pid 1234] msg   (Apache error log, UTC assumed)
const APACHE_ERROR_RE = /^\[(?:[A-Z][a-z]{2}) ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3})\d*)? (\d{4})\]/;

const LEADING_ISO_STAMP = "\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:[.,]\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?";
const LEADING_ISO_RE = new RegExp(`^(?:\\[\\s*(${LEADING_ISO_STAMP})\\s*\\]|(${LEADING_ISO_STAMP}))`);

/* ------------------------------------------------------------------ levels */

function mapNumericLevel(n) {
  if (!Number.isFinite(n)) return null;
  if (n >= 10) {
    // bunyan / pino style: 10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal
    if (n >= 50) return "error";
    if (n >= 40) return "warn";
    if (n >= 30) return "info";
    return "debug";
  }
  if (n >= 0) {
    // syslog severity: 0 emerg .. 4 warning .. 6 info .. 7 debug
    if (n <= 3) return "error";
    if (n === 4) return "warn";
    if (n <= 6) return "info";
    return "debug";
  }
  return null;
}

function mapLevelToken(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return mapNumericLevel(value);
  if (typeof value !== "string") return null;
  const s = value.trim().toLowerCase();
  if (!s) return null;
  if (LEVEL_ALIASES.has(s)) return LEVEL_ALIASES.get(s);
  if (/^-?\d+$/.test(s)) return mapNumericLevel(Number(s));
  return null;
}

function dominantLevel(a, b) {
  const sa = a ? SEVERITY[a] : undefined;
  const sb = b ? SEVERITY[b] : undefined;
  if (sa === undefined && sb === undefined) return null;
  if (sa === undefined) return b;
  if (sb === undefined) return a;
  return sa >= sb ? a : b;
}

/** Level from an HTTP status field (500+ error, 400+ warn, else info); null when absent or not a status. */
function statusFieldLevel(raw) {
  for (const key of STATUS_KEYS) {
    const v = raw[key];
    if (v === null || v === undefined || typeof v === "boolean") continue;
    if (typeof v !== "number" && typeof v !== "string") continue;
    if (typeof v === "string" && !/^\s*\d{3}\s*$/.test(v)) continue;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 100 || n > 599) continue;
    return n >= 500 ? "error" : n >= 400 ? "warn" : "info";
  }
  return null;
}

function priorityLevel(pri) {
  const sev = pri % 8;
  if (sev <= 3) return "error";
  if (sev === 4) return "warn";
  if (sev === 7) return "debug";
  return "info";
}

function keywordLevel(text) {
  if (text === null || text === undefined) return null;
  const s = String(text);
  if (!s) return null;
  const cleaned = s.replace(NEGATED_RE, " ").replace(ZERO_COUNT_RE, " ");
  if (ERROR_RE.test(cleaned)) return "error";
  if (WARN_RE.test(cleaned)) return "warn";
  const dbg = DEBUG_RE.test(cleaned);
  const inf = INFO_RE.test(cleaned);
  if (dbg && inf) {
    // Both words appear: "debug" is the rarer, more specific signal and wins unless the
    // line explicitly opens with an info/notice level token ("INFO verbose logging on").
    if (LEADING_DEBUG_RE.test(cleaned)) return "debug";
    if (LEADING_INFO_RE.test(cleaned)) return "info";
    return "debug";
  }
  if (dbg) return "debug";
  if (inf) return "info";
  return null;
}

/**
 * Classify a log message by keywords. `hint` (a level name such as "info") is
 * only used when the text itself carries no signal.
 */
function detectLevel(text, hint) {
  const kw = keywordLevel(text);
  if (kw) return kw;
  const h = mapLevelToken(hint);
  return h || "plain";
}

/* ------------------------------------------------------------------- times */

function safeIso(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function epochToIso(n) {
  if (!Number.isFinite(n)) return null;
  const abs = Math.abs(n);
  // < 1e11: seconds, < 1e14: milliseconds, < 1e17: microseconds, else nanoseconds
  const ms = abs < 1e11 ? n * 1000 : abs < 1e14 ? n : abs < 1e17 ? n / 1e3 : n / 1e6;
  return safeIso(ms);
}

function normalizeFraction(s) {
  // Date.parse keeps milliseconds only; trim the rest.
  return s.replace(/(\.\d{3})\d+/, "$1");
}

/** Reject impossible calendar values that Date.parse would silently roll over (e.g. Feb 30). */
function validCalendar(s) {
  const m = CALENDAR_RE.exec(s);
  if (!m) return true;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = m[6] === undefined ? 0 : Number(m[6]);
  if (month < 1 || month > 12 || day < 1) return false;
  if (hh > 23 || mm > 59 || ss > 60) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= daysInMonth;
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? safeIso(t) : null;
  }
  if (typeof value === "number") return epochToIso(value);
  if (typeof value === "bigint") return epochToIso(Number(value));
  if (typeof value !== "string") return null;
  let s = value.trim();
  if (!s) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return epochToIso(Number(s));
  // Log4j / logback style fractions: 2026-12-28 04:12:03,123
  s = s.replace(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}),(\d+)/, "$1.$2");
  if (!validCalendar(s)) return null;

  const local = ISO_LOCAL_RE.exec(s);
  if (local) {
    const iso = Date.parse(`${local[1]}T${normalizeFraction(local[2])}Z`);
    return Number.isNaN(iso) ? null : safeIso(iso);
  }
  const iso = Date.parse(normalizeFraction(s).replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(iso)) return null;
  return safeIso(iso);
}

function parseNginxTime(token) {
  return toIso(token.trim().replace(/\//g, "-"));
}

function parseAccessTime(token) {
  const raw = token.trim();
  const m = ACCESS_TIME_RE.exec(raw);
  if (!m) return toIso(raw);
  const mon = MONTHS[m[2].toLowerCase()];
  if (mon === undefined) return null;
  const day = Number(m[1]);
  const year = Number(m[3]);
  const [hh, mm, ss] = m[4].split(":").map(Number);
  if (day < 1 || day > 31 || hh > 23 || mm > 59 || ss > 60) return null;
  let ms = Date.UTC(year, mon, day, hh, mm, Math.min(ss, 59));
  const check = new Date(ms);
  if (check.getUTCMonth() !== mon || check.getUTCDate() !== day) return null;
  if (m[5]) {
    const sign = m[5][0] === "-" ? -1 : 1;
    const oh = Number(m[5].slice(1, 3));
    const om = Number(m[5].slice(3, 5));
    ms -= sign * (oh * 60 + om) * 60000;
  }
  return safeIso(ms);
}

function parseApacheTime(m) {
  const mon = MONTHS[m[1].toLowerCase()];
  if (mon === undefined) return null;
  const day = Number(m[2]);
  const hh = Number(m[3]);
  const mm = Number(m[4]);
  const ss = Number(m[5]);
  const ms = m[6] ? Number(m[6].padEnd(3, "0")) : 0;
  const year = Number(m[7]);
  if (day < 1 || day > 31 || hh > 23 || mm > 59 || ss > 60) return null;
  const t = Date.UTC(year, mon, day, hh, mm, Math.min(ss, 59), ms);
  const d = new Date(t);
  if (d.getUTCMonth() !== mon || d.getUTCDate() !== day) return null;
  return safeIso(t);
}

function bsdSyslogTime(monthName, dayStr, hhStr, mmStr, ssStr, nowMs) {
  const mon = MONTHS[monthName.toLowerCase()];
  if (mon === undefined) return null;
  const day = Number(dayStr);
  const hh = Number(hhStr);
  const mm = Number(mmStr);
  const ss = Number(ssStr);
  if (day < 1 || day > 31 || hh > 23 || mm > 59 || ss > 60) return null;
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  const year = new Date(now).getUTCFullYear();
  const build = (y) => {
    const ms = Date.UTC(y, mon, day, hh, mm, Math.min(ss, 59));
    const d = new Date(ms);
    if (d.getUTCMonth() !== mon || d.getUTCDate() !== day) return null;
    return ms;
  };
  let ms = build(year);
  if (ms === null) return null;
  // Lines written on Dec 31 can still be read on Jan 1: roll back to last year.
  if (ms > now + DAY_MS) {
    const prev = build(year - 1);
    if (prev !== null) ms = prev;
  }
  return safeIso(ms);
}

/* -------------------------------------------------------------- extraction */

function stripTrailingNewlines(s) {
  return s.replace(/[\r\n]+$/, "");
}

function stringifyValue(v) {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    try {
      const json = JSON.stringify(v);
      return json === undefined ? String(v) : json;
    } catch {
      return "[unserializable]";
    }
  }
  return String(v);
}

function formatExtraValue(v) {
  if (typeof v === "string") {
    return /[\s"=]/.test(v) ? JSON.stringify(v) : v;
  }
  return String(v);
}

function isDockerWrapper(obj) {
  if (typeof obj.log !== "string") return false;
  if ("msg" in obj || "message" in obj || "level" in obj || "severity" in obj || "lvl" in obj || "levelname" in obj) {
    return false;
  }
  if ("stream" in obj) return true;
  const keys = Object.keys(obj);
  return keys.length > 0 && keys.every((k) => k === "log" || k === "time" || k === "timestamp" || k === "ts");
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** A JSON object written by an app that was captured inside a docker json-file wrapper. */
function parseInnerJson(text) {
  const t = text.trim();
  if (t.length < 2 || t.charCodeAt(0) !== 123 || t.charCodeAt(t.length - 1) !== 125) return null;
  let obj;
  try {
    obj = JSON.parse(t);
  } catch {
    return null;
  }
  if (!isPlainObject(obj) || isDockerWrapper(obj)) return null;
  return obj;
}

function parseJsonObject(raw, hint) {
  let at = null;
  let text = "";
  let level = null;

  if (isDockerWrapper(raw)) {
    const timeVal = raw.time !== undefined && raw.time !== null
      ? raw.time
      : raw.timestamp !== undefined && raw.timestamp !== null ? raw.timestamp : raw.ts;
    at = toIso(timeVal);
    text = stripTrailingNewlines(stringifyValue(raw.log));
    // Containers that log JSON to stdout arrive wrapped: flatten the inner app line too.
    const inner = parseInnerJson(text);
    if (inner) {
      const parsed = parseJsonObject(inner, hint);
      text = parsed.text;
      level = parsed.level;
      // The wrapper time is when docker read the line; keep it unless it is unusable.
      if (!at && parsed.at) at = parsed.at;
    } else {
      // Not app JSON: flatten the captured line like any other log line so wrapped nginx/access
      // records keep their status-based level (and timestamp when the wrapper time is unusable).
      const flattened = parseLogLine(text, hint !== undefined ? { hint } : undefined);
      level = flattened.level;
      if (!at && flattened.at) at = flattened.at;
    }
    return { at, text, level };
  }

  // Prefer the first time key that yields a usable timestamp (a corrupt `time` falls through to `ts`).
  for (const key of TIME_KEYS) {
    if (raw[key] !== undefined && raw[key] !== null) {
      const parsed = toIso(raw[key]);
      if (parsed) {
        at = parsed;
        break;
      }
    }
  }

  let msg = "";
  for (const key of MSG_KEYS) {
    if (raw[key] !== undefined && raw[key] !== null) {
      msg = stringifyValue(raw[key]);
      break;
    }
  }

  const extras = [];
  for (const key of Object.keys(raw)) {
    if (RESERVED_KEYS.has(key)) continue;
    const v = raw[key];
    if (v === null || v === undefined) continue;
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean" || t === "bigint") {
      extras.push(`${key}=${formatExtraValue(v)}`);
    }
  }
  text = extras.length > 0 ? (msg ? `${msg} ${extras.join(" ")}` : extras.join(" ")) : msg;

  let mapped;
  for (const key of LEVEL_KEYS) {
    if (raw[key] !== undefined && raw[key] !== null) {
      mapped = mapLevelToken(raw[key]);
      break;
    }
  }
  if (mapped) {
    level = mapped;
  } else {
    // An explicit level field wins; next comes an HTTP status field (access-style JSON),
    // then keywords, the caller's hint, and finally "info" for app JSON lines.
    level = statusFieldLevel(raw) || keywordLevel(text) || mapLevelToken(hint) || "info";
  }
  return { at, text, level };
}

// Leading logfmt fields: ts=2026-12-28T04:12:03Z level=error msg="boom" (quoted values may hold spaces).
const LOGFMT_START_RE = /^[A-Za-z_@][A-Za-z0-9_.\-@]*=/;
const LOGFMT_FIELD_RE = /([A-Za-z_@][A-Za-z0-9_.\-@]*)=("(?:[^"\\]|\\.)*"?|\S*)/y;

/**
 * Read leading `key=value` fields from a logfmt line. Returns { at, level } when one of
 * the time keys holds a usable timestamp, otherwise null so other parsers can try.
 */
function parseLogfmt(t) {
  if (!LOGFMT_START_RE.test(t)) return null;
  const fields = new Map();
  let pos = 0;
  while (pos < t.length) {
    LOGFMT_FIELD_RE.lastIndex = pos;
    const m = LOGFMT_FIELD_RE.exec(t);
    if (!m) break;
    let value = m[2];
    if (value.length >= 2 && value.charCodeAt(0) === 34 && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(["\\])/g, "$1").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
    }
    const key = m[1].toLowerCase();
    if (!fields.has(key)) fields.set(key, value);
    pos = LOGFMT_FIELD_RE.lastIndex;
    while (pos < t.length && /\s/.test(t[pos])) pos += 1;
  }
  if (fields.size === 0) return null;

  let at = null;
  for (const key of TIME_KEYS) {
    if (!fields.has(key)) continue;
    const parsed = toIso(fields.get(key));
    if (parsed) {
      at = parsed;
      break;
    }
  }
  if (!at) return null;

  let level = null;
  for (const key of LEVEL_KEYS) {
    if (!fields.has(key)) continue;
    const mapped = mapLevelToken(fields.get(key));
    if (mapped) {
      level = mapped;
      break;
    }
  }
  return { at, level };
}

function parseSyslog(t, hint, nowMs) {
  let pri = null;
  let body = t;
  const pm = /^<(\d{1,3})>/.exec(t);
  if (pm) {
    const p = Number(pm[1]);
    if (p >= 0 && p <= 191) {
      pri = p;
      body = t.slice(pm[0].length);
    }
  }

  let at = null;
  let matched = false;
  const rfc = RFC5424_RE.exec(body);
  if (rfc) {
    at = toIso(rfc[1]);
    matched = true;
  } else {
    const bsd = BSD_SYSLOG_RE.exec(body);
    if (bsd) {
      at = bsdSyslogTime(bsd[1], bsd[2], bsd[3], bsd[4], bsd[5], nowMs);
      matched = true;
    }
  }
  if (!matched) return null;

  let level = keywordLevel(t);
  if (pri !== null) level = dominantLevel(priorityLevel(pri), level);
  if (!level) level = mapLevelToken(hint);
  return { at, level: level || "plain", text: t };
}

function truncateText(text) {
  if (text.length <= MAX_TEXT) return text;
  let cut = MAX_TEXT;
  const code = text.charCodeAt(cut - 1);
  // Never leave half of a surrogate pair at the end.
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return text.slice(0, cut);
}

/**
 * Parse one raw log line into { at, level, text }.
 *
 * Recognised shapes, in order: JSON lines (app logs and docker json-file
 * wrappers), nginx error lines, combined access lines, syslog lines, and a
 * generic keyword fallback. `hint` is an optional level name used when the
 * line carries no level of its own.
 */
function parseLogLine(raw, options) {
  const opts = isPlainObject(options) ? options : {};
  const hint = opts.hint;

  let s = raw === null || raw === undefined ? "" : typeof raw === "string" ? raw : String(raw);
  s = stripTrailingNewlines(s);
  const t = s.trim();

  let at = null;
  let level = null;
  let text = t;

  let json = null;
  if (t.length >= 2 && t.charCodeAt(0) === 123 && t.charCodeAt(t.length - 1) === 125) {
    try {
      const candidate = JSON.parse(t);
      if (isPlainObject(candidate)) json = candidate;
    } catch {
      json = null;
    }
  }

  if (json) {
    const parsed = parseJsonObject(json, hint);
    at = parsed.at;
    level = parsed.level;
    text = parsed.text;
  } else {
    const nginxError = NGINX_ERROR_RE.exec(t);
    const access = nginxError ? null : ACCESS_RE.exec(t);
    if (nginxError) {
      at = parseNginxTime(nginxError[1]);
      level = mapLevelToken(nginxError[2]) || detectLevel(t, hint);
      text = t;
    } else if (access) {
      at = parseAccessTime(access[1]);
      const status = Number(access[3]);
      level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
      text = t;
    } else {
      const apacheError = APACHE_ERROR_RE.exec(t);
      if (apacheError) {
        at = parseApacheTime(apacheError);
        const rest = t.slice(apacheError[0].length);
        const tag = /^\s+\[[^\]]*?:([A-Za-z]+)\]/.exec(rest) || /^\s+\[([A-Za-z]+)\]/.exec(rest);
        level = (tag && mapLevelToken(tag[1])) || detectLevel(t, hint);
        text = t;
      } else {
        const syslog = parseSyslog(t, hint);
        if (syslog) {
          at = syslog.at;
          level = syslog.level;
          text = syslog.text;
        } else {
          const logfmt = parseLogfmt(t);
          if (logfmt) {
            at = logfmt.at;
            level = logfmt.level || keywordLevel(t) || mapLevelToken(hint) || "plain";
          } else {
            const lead = LEADING_ISO_RE.exec(t);
            if (lead) at = toIso((lead[1] || lead[2]).replace(",", "."));
            level = detectLevel(t, hint);
          }
          text = t;
        }
      }
    }
  }

  text = truncateText(stripTrailingNewlines(text));
  return { at: at || null, level: level || "plain", text };
}

module.exports = { parseLogLine, detectLevel };
