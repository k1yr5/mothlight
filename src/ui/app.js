/* mothlight client app — classic script, loaded with defer. No modules, no dependencies.
 * Connects to /api/stream (SSE), keeps a bounded log ring, and renders every view from
 * the latest snapshot. All dynamic text goes through textContent / DOM APIs. */
(function () {
  "use strict";

  var MAX_LOGS = 1500;
  var CLEAR_MEMORY = 600; // cleared ids remembered so reconnect replays (<= 400 lines) stay hidden
  var VIEWS = ["pulse", "logs", "network", "processes", "databases", "about"];
  var LEVELS = ["error", "warn", "info", "debug", "plain"];
  var DASH = "\u2014";
  var COLORS = { amber: "#F5C77E", moss: "#A9D3B0", coral: "#F3AB9B", sky: "#A3CAE6" };
  var NET_PORT_COLS = ["Address", "Proto", "Access", "Process", "PID"];
  var PROC_COLS = ["PID", "Name", "User", "CPU %", "Memory %", "RSS", "Elapsed", "Command"];
  var CLI_EXAMPLES = [
    "# follow specific log files",
    "node mothlight.js --logs /var/log/nginx/error.log,/srv/app/app.log",
    "",
    "# inspect SQLite databases (opened read-only)",
    "node mothlight.js --db /srv/app/data/shop.sqlite",
    "",
    "# pick a port",
    "node mothlight.js --port 8080",
    "",
    "# listen beyond localhost (a token is required)",
    'node mothlight.js --host 0.0.0.0 --token "choose-a-secret"',
    "",
    "# try it with a simulated host",
    "node mothlight.js --demo",
  ].join("\n");

  // ---------- state ----------
  var snapshot = null; // latest snapshot on screen (frozen while paused)
  var pendingSnapshot = null; // newest snapshot buffered while rendering is paused
  var pendingSnapshotAt = 0;
  var snapReceivedAt = 0; // local clock when the snapshot arrived (immune to server/client clock skew)
  var logBuf = []; // { key, line }
  var seenIds = new Set(); // keys currently held in logBuf (kept in step with ring trims)
  var mutedIds = new Set(); // recently cleared keys, oldest first, capped at CLEAR_MEMORY
  var localSeq = 0;
  var pendingNew = 0;
  var paused = false;
  var pauseCutoffKey = null; // newest log key visible when rendering was paused
  var frozenBuf = null; // copy of logBuf taken when paused, so ring trimming never empties the frozen view
  var procNoteText = null;
  var aboutSig = "";
  var aboutUptime = null;
  var conn = "connecting"; // connecting | live | down
  var currentRoute = "pulse";
  var lastRoute = null; // last applied route, so navigation (not the initial load) can reset outer scroll
  var query = "";
  var sourceSig = "";
  var logsRendered = false;
  var logScroller = null;
  var logRenderQueued = false;
  var eventSource = null;
  var reconnectTimer = null;
  var hasSnapshot = false;
  var currentStartedAt = null;
  // After a reconnect the server replays its recent lines before the snapshot. Hold that replay
  // until the snapshot arrives: if meta.startedAt changed, the server restarted and its line ids
  // start over, so the old ring must be dropped before the replay is ingested.
  var awaitingReplay = false;
  var replayLines = [];
  var replayTimer = null;
  var REPLAY_MAX = 600;
  var sparkData = new Map();
  var sparkObserver = null;
  var observedSparks = new Set();
  var diskHist = [];
  var diskSnap = null;

  var intFmt = new Intl.NumberFormat("en-US");

  // ---------- formatting ----------
  function isNum(v) {
    return typeof v === "number" && isFinite(v);
  }
  function fmtInt(n) {
    return isNum(n) ? intFmt.format(Math.round(n)) : DASH;
  }
  function fmtBytes(n) {
    if (!isNum(n)) return DASH;
    var neg = n < 0;
    var v = Math.abs(n);
    var units = ["B", "KB", "MB", "GB", "TB"];
    if (v < 1024) return (neg ? "-" : "") + Math.round(v) + " B";
    var i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    if (Number(v.toFixed(1)) >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return (neg ? "-" : "") + v.toFixed(1) + " " + units[i];
  }
  function fmtRate(n) {
    return isNum(n) ? fmtBytes(n) + "/s" : DASH;
  }
  function fmtPct(n, digits) {
    if (!isNum(n)) return DASH;
    return n.toFixed(digits === undefined ? 0 : digits) + "%";
  }
  function fmtDuration(sec) {
    if (!isNum(sec) || sec < 0) return DASH;
    var s = Math.floor(sec);
    var d = Math.floor(s / 86400);
    var h = Math.floor((s % 86400) / 3600);
    var m = Math.floor((s % 3600) / 60);
    var ss = s % 60;
    if (d > 0) return d + "d " + h + "h";
    if (h > 0) return h + "h " + m + "m";
    if (m > 0) return m + "m " + ss + "s";
    return ss + "s";
  }
  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }
  function fmtTime(iso) {
    if (!iso) return DASH;
    var d = new Date(iso);
    if (isNaN(d.getTime())) return DASH;
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }
  function fmtDateTime(iso) {
    if (!iso) return DASH;
    var d = new Date(iso);
    if (isNaN(d.getTime())) return DASH;
    return (
      d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
      " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds())
    );
  }
  function fmtAge(seconds) {
    var diff = isNum(seconds) ? Math.max(0, Math.round(seconds)) : 0;
    if (diff < 4) return "just now";
    if (diff < 60) return diff + "s ago";
    var m = Math.floor(diff / 60);
    if (m < 60) return m + "m ago";
    var h = Math.floor(m / 60);
    if (h < 48) return h + "h ago";
    return Math.floor(h / 24) + "d ago";
  }
  function txt(v) {
    return v === null || v === undefined || v === "" ? DASH : String(v);
  }
  function fmtAddr(addr, port) {
    var a = addr === null || addr === undefined || addr === "" ? "*" : String(addr);
    if (!isNum(port)) return a;
    if (a.indexOf(":") >= 0 && a.charAt(0) !== "[") return "[" + a + "]:" + port;
    return a + ":" + port;
  }
  function truncate(str, max) {
    var s = String(str);
    if (s.length <= max) return s;
    return s.slice(0, max - 1) + "\u2026";
  }
  function plural(n, one, many) {
    return n === 1 ? one : many;
  }

  // ---------- DOM helpers ----------
  function byId(id) {
    return document.getElementById(id);
  }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }
  function setText(id, value) {
    var node = byId(id);
    if (!node) return;
    var next = value === undefined || value === null ? "" : String(value);
    // Change-guarded: repeated snapshots with the same headline must not churn the DOM,
    // so these nodes can safely sit inside live regions.
    if (node.textContent !== next) node.textContent = next;
  }
  function setHidden(node, hidden) {
    if (node) node.hidden = Boolean(hidden);
  }
  function td(text, className) {
    var cell = el("td", className || null, text);
    return cell;
  }
  function emptyRow(colspan, message) {
    var tr = document.createElement("tr");
    var cell = td(message, "empty");
    cell.colSpan = colspan;
    tr.appendChild(cell);
    return tr;
  }
  function safe(fn) {
    try {
      fn();
    } catch (err) {
      if (window.console && typeof console.error === "function") console.error("mothlight ui:", err);
    }
  }
  function readSelect(id) {
    var node = byId(id);
    return node && typeof node.value === "string" ? node.value : "";
  }

  // Returns the tbody to fill for a table-like container. Works whether the shell authored
  // a full <table> (or a wrapper with one) or left an empty container.
  function ensureTable(container, columns) {
    if (!container) return null;
    var tbody = null;
    if (container.tagName === "TBODY") {
      tbody = container;
    } else {
      var table = null;
      if (container.tagName === "TABLE") table = container;
      else table = container.querySelector("table");
      if (!table) {
        table = el("table", "data-table");
        var wrap = el("div", "table-wrap");
        container.textContent = "";
        wrap.appendChild(table);
        container.appendChild(wrap);
      }
      var thead = table.querySelector("thead");
      if (!thead) {
        thead = document.createElement("thead");
        table.insertBefore(thead, table.firstChild);
      }
      if (!thead.children.length) {
        var hrow = document.createElement("tr");
        for (var i = 0; i < columns.length; i++) {
          var th = el("th", null, columns[i]);
          th.scope = "col";
          hrow.appendChild(th);
        }
        thead.appendChild(hrow);
      }
      tbody = table.querySelector("tbody");
      if (!tbody) {
        tbody = document.createElement("tbody");
        table.appendChild(tbody);
      }
    }
    return tbody;
  }

  // ---------- sparklines ----------
  function rgba(hex, alpha) {
    var h = String(hex || COLORS.amber).replace("#", "");
    if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
    var n = parseInt(h, 16);
    if (isNaN(n)) return "rgba(245, 199, 126, " + alpha + ")";
    return "rgba(" + ((n >> 16) & 255) + ", " + ((n >> 8) & 255) + ", " + (n & 255) + ", " + alpha + ")";
  }
  function drawSpark(canvas, values, color) {
    if (!canvas || typeof canvas.getContext !== "function") return;
    var w = canvas.clientWidth;
    var h = canvas.clientHeight;
    if (!w || !h) return; // hidden view: a resize observer draws it once it has a size
    var dpr = window.devicePixelRatio || 1;
    var pw = Math.max(1, Math.round(w * dpr));
    var ph = Math.max(1, Math.round(h * dpr));
    if (pw > 8192 || ph > 8192) return;
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    var ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    var data = [];
    if (Array.isArray(values)) {
      for (var i = 0; i < values.length; i++) if (isNum(values[i])) data.push(values[i]);
    }
    if (!data.length) return;
    if (data.length === 1) data = [data[0], data[0]];
    var min = Math.min.apply(null, data);
    var max = Math.max.apply(null, data);
    if (min > 0) min = 0;
    if (max <= min) max = min + 1;
    max = max * 1.08;
    if (max <= min) max = min + 1;
    var padTop = 3;
    var padBottom = 2;
    var innerH = Math.max(1, h - padTop - padBottom);
    var xAt = function (idx) {
      return (idx / (data.length - 1)) * w;
    };
    var yAt = function (v) {
      return padTop + (1 - (v - min) / (max - min)) * innerH;
    };
    // Horizontal control points round the line without ever overshooting a sample.
    var curve = function () {
      for (var i = 1; i < data.length; i++) {
        var mid = (xAt(i - 1) + xAt(i)) / 2;
        ctx.bezierCurveTo(mid, yAt(data[i - 1]), mid, yAt(data[i]), xAt(i), yAt(data[i]));
      }
    };
    var fill = ctx.createLinearGradient(0, 0, 0, h);
    fill.addColorStop(0, rgba(color, 0.28));
    fill.addColorStop(1, rgba(color, 0.02));
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.lineTo(0, yAt(data[0]));
    curve();
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(0, yAt(data[0]));
    curve();
    ctx.strokeStyle = color || COLORS.amber;
    ctx.lineWidth = 2.5;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();
  }
  function setSpark(canvas, values, color) {
    if (!canvas) return;
    var clean = [];
    if (Array.isArray(values)) {
      for (var i = 0; i < values.length; i++) if (isNum(values[i])) clean.push(values[i]);
    }
    sparkData.set(canvas, { values: clean, color: color });
    if (sparkObserver && !observedSparks.has(canvas)) {
      observedSparks.add(canvas);
      try {
        sparkObserver.observe(canvas);
      } catch (_) {
        /* ignore */
      }
    }
    drawSpark(canvas, clean, color);
  }
  function drawAllSparks() {
    sparkData.forEach(function (entry, canvas) {
      drawSpark(canvas, entry.values, entry.color);
    });
  }
  function initSparkObserver() {
    if (typeof ResizeObserver !== "undefined") {
      sparkObserver = new ResizeObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          var target = entries[i].target;
          var entry = sparkData.get(target);
          if (entry) drawSpark(target, entry.values, entry.color);
        }
      });
    }
    var ids = ["stat-cpu", "stat-mem", "stat-disk", "stat-net"];
    for (var i = 0; i < ids.length; i++) {
      var tile = byId(ids[i]);
      var canvas = tile ? tile.querySelector("canvas.spark") : null;
      if (!canvas) continue;
      if (sparkObserver && !observedSparks.has(canvas)) {
        observedSparks.add(canvas);
        try {
          sparkObserver.observe(canvas);
        } catch (_) {
          /* ignore */
        }
      }
    }
  }
  function tileParts(id) {
    var tile = byId(id);
    if (!tile) return null;
    return {
      value: tile.querySelector(".stat-value"),
      sub: tile.querySelector(".stat-sub"),
      canvas: tile.querySelector("canvas.spark"),
    };
  }

  // ---------- header, connection state, pause ----------
  function updateLive() {
    var indicator = byId("live-indicator");
    if (indicator) {
      indicator.dataset.state = conn;
      indicator.classList.toggle("is-live", conn === "live");
      indicator.classList.toggle("is-down", conn === "down");
      indicator.classList.toggle("is-connecting", conn === "connecting");
    }
    var dot = byId("live-dot");
    if (dot) {
      dot.dataset.state = conn;
      dot.classList.toggle("is-live", conn === "live");
      dot.classList.toggle("is-down", conn === "down");
    }
    var label = byId("live-label");
    if (label) {
      label.textContent = conn === "live" ? "Live" : conn === "down" ? "Reconnecting\u2026" : "Connecting\u2026";
    }
    var banner = byId("conn-banner");
    if (banner) {
      var show = conn === "down";
      if (show) banner.textContent = "Connection lost \u2014 retrying\u2026";
      banner.hidden = !show;
      banner.classList.toggle("is-visible", show);
    }
  }
  function setConn(state) {
    conn = state;
    updateLive();
  }
  function updatePauseButton() {
    var btn = byId("btn-pause");
    if (!btn) return;
    btn.textContent = paused ? "Paused \u00b7 " + pendingNew + " new" : "Pause";
    btn.setAttribute("aria-pressed", paused ? "true" : "false");
    btn.classList.toggle("is-paused", paused);
  }
  function setPaused(next) {
    paused = Boolean(next);
    if (paused) {
      frozenBuf = logBuf.slice();
      pauseCutoffKey = logBuf.length ? logBuf[logBuf.length - 1].key : null;
    } else {
      pauseCutoffKey = null;
      frozenBuf = null;
      pendingNew = 0;
      // Apply the newest buffered snapshot once, so every view jumps forward together.
      // While paused, snapshot itself stays frozen: switching views never reveals newer data.
      if (pendingSnapshot) {
        snapshot = pendingSnapshot;
        snapReceivedAt = pendingSnapshotAt || Date.now();
        pendingSnapshot = null;
        pendingSnapshotAt = 0;
      }
    }
    updatePauseButton();
    if (!paused) safe(renderAll);
  }
  function initPause() {
    var btn = byId("btn-pause");
    if (btn) {
      btn.addEventListener("click", function () {
        setPaused(!paused);
      });
    }
    updatePauseButton();
  }
  function updateUpdatedAt() {
    var node = byId("updated-at");
    if (!node) return;
    if (!snapshot) {
      node.textContent = DASH;
      return;
    }
    var meta = snapshot.meta || {};
    var ageSec = snapReceivedAt ? (Date.now() - snapReceivedAt) / 1000 : 0;
    node.textContent = fmtAge(ageSec);
    node.title = meta.now ? fmtDateTime(meta.now) + " (" + String(meta.now) + ")" : "";
  }
  function tickAges() {
    if (snapshot && !paused) updateUpdatedAt();
  }
  function renderHeader() {
    if (!snapshot) return;
    var meta = snapshot.meta || {};
    var host = byId("host-chip");
    if (host) {
      host.textContent = txt(meta.hostname);
      host.title = meta.hostname ? "host " + String(meta.hostname) : "";
    }
    var mode = byId("mode-chip");
    if (mode) {
      var m = meta.mode === "demo" ? "demo" : meta.mode === "live" ? "live" : null;
      mode.textContent = m || DASH;
      if (m) mode.dataset.mode = m;
    }
    document.title = meta.hostname ? "mothlight \u00b7 " + String(meta.hostname) : "mothlight";
    updateUpdatedAt();
  }

  // ---------- shared mini list ----------
  function renderMiniList(container, items, emptyText) {
    if (!container) return;
    container.textContent = "";
    if (!items.length) {
      container.appendChild(el("p", "empty", emptyText));
      return;
    }
    var ul = el("ul", "mini-list");
    for (var i = 0; i < items.length; i++) ul.appendChild(items[i]);
    container.appendChild(ul);
  }
  function miniRow(mainNodes, metaText) {
    var li = el("li", "mini-row");
    var line = el("div", "mini-line");
    for (var i = 0; i < mainNodes.length; i++) line.appendChild(mainNodes[i]);
    li.appendChild(line);
    if (metaText) li.appendChild(el("div", "mini-meta", metaText));
    return li;
  }

  // ---------- pulse ----------
  function severityOf(insight) {
    var sev = insight && insight.severity;
    return sev === "warn" || sev === "notice" || sev === "note" ? sev : "note";
  }
  function renderInsightList(list) {
    var box = byId("insight-list");
    if (!box) return;
    box.textContent = "";
    if (!list.length) {
      box.appendChild(el("li", "empty", "No observations yet. mothlight is still taking its first samples."));
      return;
    }
    for (var i = 0; i < list.length; i++) {
      var ins = list[i] || {};
      var sev = severityOf(ins);
      var item = el("li", "insight insight-item insight-" + sev);
      item.dataset.severity = sev;
      if (ins.id !== undefined && ins.id !== null) item.dataset.id = String(ins.id);
      var card = el("article", "insight-card insight-card-" + sev + " is-" + sev);
      card.dataset.severity = sev;
      var head = el("div", "insight-head");
      head.appendChild(el("span", "chip chip-" + sev, sev));
      head.appendChild(el("h3", "insight-title", txt(ins.title)));
      card.appendChild(head);
      if (ins.detail !== undefined && ins.detail !== null && ins.detail !== "") {
        card.appendChild(el("p", "insight-detail", String(ins.detail)));
      }
      var evidence = Array.isArray(ins.evidence) ? ins.evidence : [];
      if (evidence.length) {
        var ul = el("ul", "insight-evidence");
        for (var e = 0; e < evidence.length; e++) ul.appendChild(el("li", null, String(evidence[e])));
        card.appendChild(ul);
      }
      item.appendChild(card);
      box.appendChild(item);
    }
  }
  function lastNumber(arr) {
    if (!Array.isArray(arr)) return null;
    for (var i = arr.length - 1; i >= 0; i--) if (isNum(arr[i])) return arr[i];
    return null;
  }
  function sumRate(ifaces, key) {
    var total = 0;
    var any = false;
    for (var i = 0; i < ifaces.length; i++) {
      var v = ifaces[i] ? ifaces[i][key] : null;
      if (isNum(v)) {
        total += v;
        any = true;
      }
    }
    return any ? total : null;
  }
  function renderPulse() {
    if (!snapshot) return;
    var sys = snapshot.system || {};
    var net = snapshot.network || {};
    var hist = snapshot.history || {};
    var rawInsights = Array.isArray(snapshot.insights) ? snapshot.insights.filter(Boolean) : [];
    var nonAll = rawInsights.filter(function (i) {
      return i.id !== "all-clear";
    });
    var n = nonAll.length;

    // headline + sub
    setText("headline", n === 0 ? "Nothing needs attention." : n === 1 ? "1 thing worth a look." : n + " things worth a look.");
    var headline = byId("headline");
    if (headline) {
      headline.dataset.state = n === 0 ? "calm" : "attention";
      headline.classList.toggle("is-calm", n === 0);
      headline.classList.toggle("needs-attention", n > 0);
    }
    var sub = "";
    if (n === 0) {
      var clear = null;
      for (var c = 0; c < rawInsights.length; c++) if (rawInsights[c].id === "all-clear") clear = rawInsights[c];
      sub = clear && clear.detail ? String(clear.detail) : "mothlight is watching this server.";
    } else {
      var counts = { warn: 0, notice: 0, note: 0 };
      for (var k = 0; k < nonAll.length; k++) {
        var s = severityOf(nonAll[k]);
        counts[s] += 1;
      }
      var parts = [];
      if (counts.warn) parts.push(counts.warn + " " + plural(counts.warn, "warning", "warnings"));
      if (counts.notice) parts.push(counts.notice + " " + plural(counts.notice, "notice", "notices"));
      if (counts.note) parts.push(counts.note + " " + plural(counts.note, "note", "notes"));
      sub = parts.join(" \u00b7 ");
    }
    var errs = Array.isArray(snapshot.errors) ? snapshot.errors.filter(Boolean) : [];
    if (errs.length) {
      var comps = [];
      for (var e2 = 0; e2 < errs.length; e2++) {
        var comp = errs[e2].component === undefined || errs[e2].component === null ? "unknown" : String(errs[e2].component);
        if (comps.indexOf(comp) < 0) comps.push(comp);
      }
      sub += (sub ? " " : "") + "Some data could not be read (" + comps.join(", ") + ").";
    }
    setText("headline-sub", sub);
    setText("insight-count", String(rawInsights.length));
    safe(function () {
      renderInsightList(rawInsights);
    });

    // stat tiles
    var cpu = sys.cpu || {};
    var tCpu = tileParts("stat-cpu");
    if (tCpu) {
      if (tCpu.value) tCpu.value.textContent = fmtPct(cpu.usagePct, 1);
      if (tCpu.sub) {
        var cores = isNum(cpu.cores) ? cpu.cores + " " + plural(cpu.cores, "core", "cores") : DASH;
        tCpu.sub.textContent = cores + " \u00b7 " + txt(cpu.model);
        tCpu.sub.title = cpu.model ? String(cpu.model) : "";
      }
      setSpark(tCpu.canvas, hist.cpu, COLORS.amber);
    }
    var mem = sys.mem || {};
    var tMem = tileParts("stat-mem");
    if (tMem) {
      if (tMem.value) tMem.value.textContent = fmtPct(mem.usedPct, 1);
      if (tMem.sub) tMem.sub.textContent = fmtBytes(mem.usedBytes) + " of " + fmtBytes(mem.totalBytes) + " used";
      setSpark(tMem.canvas, hist.mem, COLORS.moss);
    }
    var disks = Array.isArray(sys.disks) ? sys.disks.filter(Boolean) : [];
    var topDisk = null;
    for (var d = 0; d < disks.length; d++) {
      if (!isNum(disks[d].usedPct)) continue;
      if (!topDisk || disks[d].usedPct > topDisk.usedPct) topDisk = disks[d];
    }
    var tDisk = tileParts("stat-disk");
    if (tDisk) {
      if (tDisk.value) tDisk.value.textContent = topDisk ? fmtPct(topDisk.usedPct, 1) : DASH;
      if (tDisk.sub) {
        if (topDisk) tDisk.sub.textContent = txt(topDisk.mount) + " \u00b7 " + fmtBytes(topDisk.usedBytes) + " of " + fmtBytes(topDisk.totalBytes);
        else if (disks.length) tDisk.sub.textContent = txt(disks[0].mount) + " \u00b7 usage not available";
        else tDisk.sub.textContent = "No disks reported";
      }
      // The snapshot has no disk history array; keep a small client-side series of the
      // highest-use mount so the tile shows a real trend across snapshots.
      if (snapshot !== diskSnap) {
        diskSnap = snapshot;
        if (topDisk && isNum(topDisk.usedPct)) {
          diskHist.push(topDisk.usedPct);
          var hs = snapshot.meta ? snapshot.meta.historySize : null;
          var cap = isNum(hs) && hs > 1 ? hs : 60;
          while (diskHist.length > cap) diskHist.shift();
        }
      }
      var diskSeries = Array.isArray(hist.disk) && hist.disk.length ? hist.disk : diskHist.slice();
      if (!diskSeries.length && topDisk && isNum(topDisk.usedPct)) diskSeries = [topDisk.usedPct, topDisk.usedPct];
      setSpark(tDisk.canvas, diskSeries, COLORS.sky);
    }
    var ifaces = Array.isArray(net.interfaces) ? net.interfaces.filter(Boolean) : [];
    var tNet = tileParts("stat-net");
    if (tNet) {
      var histRx = Array.isArray(hist.rxBps) ? hist.rxBps : [];
      var histTx = Array.isArray(hist.txBps) ? hist.txBps : [];
      var rx = lastNumber(histRx);
      var tx = lastNumber(histTx);
      if (rx === null) rx = sumRate(ifaces, "rxBps");
      if (tx === null) tx = sumRate(ifaces, "txBps");
      if (tNet.value) tNet.value.textContent = rx === null && tx === null ? DASH : fmtRate(rx) + " rx";
      if (tNet.sub) {
        tNet.sub.textContent = fmtRate(tx) + " tx \u00b7 " + ifaces.length + " " + plural(ifaces.length, "interface", "interfaces");
      }
      setSpark(tNet.canvas, histRx, COLORS.coral);
    }

    // top listeners
    var ports = Array.isArray(net.ports) ? net.ports.filter(Boolean).slice() : [];
    ports.sort(function (a, b) {
      return (
        (Number(Boolean(b.public)) - Number(Boolean(a.public))) ||
        ((Number(a.port) || 0) - (Number(b.port) || 0)) ||
        String(a.addr || "").localeCompare(String(b.addr || ""))
      );
    });
    var portRows = [];
    for (var p = 0; p < ports.length && p < 8; p++) {
      var port = ports[p];
      var isPub = Boolean(port.public);
      portRows.push(
        miniRow(
          [
            el("span", "mono mini-main", fmtAddr(port.addr, port.port)),
            el("span", isPub ? "badge badge-public" : "badge badge-loopback", isPub ? "public" : "loopback"),
          ],
          txt(port.proto) + " \u00b7 " + txt(port.process) + " \u00b7 pid " + txt(port.pid)
        )
      );
    }
    renderMiniList(byId("pulse-ports"), portRows, "No listening ports reported.");

    // top processes
    var procs = Array.isArray(snapshot.processes) ? snapshot.processes.filter(Boolean).slice(0, 5) : [];
    var procRows = [];
    for (var j = 0; j < procs.length; j++) {
      var pr = procs[j];
      procRows.push(
        miniRow(
          [
            el("span", "mini-main", txt(pr.name)),
            el("span", "mini-meta mono", fmtPct(pr.cpuPct, 1) + " cpu \u00b7 " + fmtPct(pr.memPct, 1) + " mem"),
          ],
          "pid " + txt(pr.pid) + " \u00b7 " + fmtBytes(pr.rssBytes) + " \u00b7 " + txt(pr.elapsed)
        )
      );
    }
    renderMiniList(byId("pulse-processes"), procRows, "No processes reported.");

    // databases
    var dbs = Array.isArray(snapshot.dbs) ? snapshot.dbs.filter(Boolean) : [];
    var dbRows = [];
    for (var q = 0; q < dbs.length; q++) {
      var db = dbs[q];
      var ok = Boolean(db.ok);
      var tables = Array.isArray(db.tables) ? db.tables : [];
      var tcount = isNum(db.tableCount) ? db.tableCount : tables.length;
      dbRows.push(
        miniRow(
          [
            el("span", "mini-main", txt(db.name)),
            el("span", ok ? "chip chip-ok" : "chip chip-error", ok ? "ok" : "error"),
          ],
          fmtBytes(db.sizeBytes) + " \u00b7 WAL " + fmtBytes(db.walBytes) + " \u00b7 " + fmtInt(tcount) + " " + plural(tcount, "table", "tables")
        )
      );
    }
    renderMiniList(byId("pulse-dbs"), dbRows, "No databases being watched.");
  }

  // ---------- logs ----------
  function levelLabel(lvl) {
    return lvl === "plain" ? "log" : lvl;
  }
  // While rendering is paused the list and counts stay at the lines that existed when it paused.
  function visibleBase() {
    if (!paused) return logBuf;
    // While paused the reader sees exactly the lines that existed at pause time, even after
    // the live ring has trimmed past them. frozenBuf is detached from logBuf, so trimming
    // cannot shorten what is on screen.
    if (frozenBuf) return frozenBuf;
    if (pauseCutoffKey === null) return [];
    for (var i = logBuf.length - 1; i >= 0; i--) {
      if (logBuf[i].key === pauseCutoffKey) return logBuf.slice(0, i + 1);
    }
    return [];
  }
  function levelBadgeClass(lvl) {
    if (lvl === "error") return "chip chip-error";
    if (lvl === "warn") return "chip chip-warn";
    if (lvl === "info") return "chip chip-info";
    if (lvl === "debug") return "chip chip-debug";
    return "chip chip-plain";
  }
  function updateCounts() {
    var base = visibleBase();
    var err = 0;
    var warn = 0;
    var info = 0;
    for (var i = 0; i < base.length; i++) {
      var lvl = base[i].line ? base[i].line.level : "";
      if (lvl === "error") err += 1;
      else if (lvl === "warn") warn += 1;
      else if (lvl === "info") info += 1;
    }
    setText("count-error", fmtInt(err));
    setText("count-warn", fmtInt(warn));
    setText("count-info", fmtInt(info));
    setText("count-total", fmtInt(base.length));
  }
  function findLogScroller(list) {
    var node = list;
    while (node && node !== document.body && node !== document.documentElement) {
      var view = byId("view-logs");
      if (node === view) break;
      var style = null;
      try {
        style = window.getComputedStyle(node);
      } catch (_) {
        style = null;
      }
      if (style && /(auto|scroll|overlay)/.test(String(style.overflowY || ""))) return node;
      node = node.parentElement;
    }
    return list;
  }
  function updateLogSources(snap) {
    var sel = byId("log-filter-source");
    if (!sel) return;
    var sources = snap && snap.logs && Array.isArray(snap.logs.sources) ? snap.logs.sources.filter(Boolean) : [];
    var parts = [];
    for (var i = 0; i < sources.length; i++) parts.push(String(sources[i].id) + "\u0001" + String(sources[i].name || ""));
    var sig = parts.join("\u0002");
    if (sig === sourceSig && sel.options && sel.options.length > 0) return;
    sourceSig = sig;
    var current = sel.value;
    sel.textContent = "";
    var all = el("option", null, "All sources");
    all.value = "";
    sel.appendChild(all);
    var keep = false;
    for (var s = 0; s < sources.length; s++) {
      var src = sources[s];
      var value = src.id === undefined || src.id === null ? "" : String(src.id);
      var opt = el("option", null, txt(src.name || src.path || value));
      opt.value = value;
      sel.appendChild(opt);
      if (value === current && current !== "") keep = true;
    }
    sel.value = keep ? current : "";
  }
  function lineMatches(line, level, source, q) {
    if (level && line.level !== level) return false;
    if (source && String(line.source) !== source) return false;
    if (q) {
      var text = line.text === null || line.text === undefined ? "" : String(line.text);
      if (text.toLowerCase().indexOf(q) < 0) return false;
    }
    return true;
  }
  function logRow(line) {
    var lvl = LEVELS.indexOf(line.level) >= 0 ? line.level : "plain";
    var li = el("li", "log-row level-" + lvl);
    li.dataset.level = lvl;
    if (line.id !== undefined && line.id !== null) li.dataset.id = String(line.id);
    var time = el("span", "log-time mono", fmtTime(line.at));
    if (line.at) time.title = String(line.at);
    li.appendChild(time);
    li.appendChild(el("span", levelBadgeClass(lvl) + " log-level", levelLabel(lvl)));
    li.appendChild(el("span", "log-source", txt(line.sourceName || line.source)));
    li.appendChild(el("span", "log-text", line.text === null || line.text === undefined ? DASH : String(line.text)));
    return li;
  }
  function renderLogs(opts) {
    var force = Boolean(opts && opts.force);
    var list = byId("log-list");
    if (!list) return;
    updateCounts();
    var level = readSelect("log-filter-level");
    var source = readSelect("log-filter-source");
    var base = visibleBase();
    var visible = [];
    for (var i = 0; i < base.length; i++) {
      if (lineMatches(base[i].line, level, source, query)) visible.push(base[i].line);
    }
    if (!logScroller || !document.documentElement.contains(logScroller)) logScroller = findLogScroller(list);
    var prevTop = 0;
    var nearBottom = true;
    if (logScroller) {
      prevTop = logScroller.scrollTop;
      nearBottom = !logsRendered || logScroller.scrollHeight - logScroller.scrollTop - logScroller.clientHeight <= 48;
    }
    var frag = document.createDocumentFragment();
    for (var j = 0; j < visible.length; j++) frag.appendChild(logRow(visible[j]));
    list.textContent = "";
    list.appendChild(frag);
    logsRendered = true;
    // The count pills are whole-buffer totals; when a filter narrows the rows, say so in
    // plain sight next to them so filtered rows and pill numbers never look inconsistent.
    var hint = document.querySelector("#view-logs .log-hint");
    if (hint) {
      // Total also carries debug and plain rows, which have no pill of their own; say so
      // while the whole buffer is on show so the four visible pills do not look short.
      var hintText = "Newest lines stay at the bottom. Total includes debug and log lines.";
      if (level || source || query) {
        hintText = paused
          ? "Showing " + fmtInt(visible.length) + " of " + fmtInt(base.length) + " paused " + plural(base.length, "line", "lines") + "."
          : "Showing " + fmtInt(visible.length) + " of " + fmtInt(base.length) + " buffered " + plural(base.length, "line", "lines") + ".";
      }
      if (hint.textContent !== hintText) hint.textContent = hintText;
    }
    var empty = byId("log-empty");
    if (empty) {
      var none = visible.length === 0;
      empty.hidden = !none;
      if (none) {
        if (base.length === 0 && logBuf.length > 0 && paused) empty.textContent = "Paused. New lines will appear when you resume.";
        else if (base.length === 0) empty.textContent = "No log lines yet. New lines will appear here as the files grow.";
        else empty.textContent = "No lines match these filters.";
      }
    }
    if (logScroller) {
      if (force || nearBottom) logScroller.scrollTop = logScroller.scrollHeight;
      else logScroller.scrollTop = prevTop;
    }
  }
  function scheduleLogsRender() {
    if (logRenderQueued) return;
    logRenderQueued = true;
    var run = function () {
      logRenderQueued = false;
      if (!paused && currentRoute === "logs") renderLogs({ force: false });
    };
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(run);
    else window.setTimeout(run, 16);
  }
  function addLines(lines) {
    var added = 0;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line || typeof line !== "object") continue;
      var rawId = line.id;
      var key = rawId === undefined || rawId === null ? "local:" + localSeq++ : String(rawId);
      if (seenIds.has(key) || mutedIds.has(key)) continue;
      seenIds.add(key);
      logBuf.push({ key: key, line: line });
      added += 1;
    }
    if (added === 0) return;
    while (logBuf.length > MAX_LOGS) {
      var old = logBuf.shift();
      seenIds.delete(old.key);
    }
    if (paused) {
      pendingNew = Math.min(MAX_LOGS, pendingNew + added);
      updatePauseButton();
      return;
    }
    updateCounts();
    scheduleLogsRender();
  }
  function clearLogs() {
    // Remember the cleared lines (bounded) so the stream's reconnect replay cannot bring them
    // back, while keeping seenIds limited to what the ring actually holds.
    for (var i = 0; i < logBuf.length; i++) {
      var key = logBuf[i].key;
      seenIds.delete(key);
      mutedIds.delete(key);
      mutedIds.add(key);
    }
    while (mutedIds.size > CLEAR_MEMORY) {
      var oldest = mutedIds.values().next().value;
      mutedIds.delete(oldest);
    }
    logBuf = [];
    pauseCutoffKey = null;
    frozenBuf = paused ? [] : null;
    pendingNew = 0;
    updatePauseButton();
    updateCounts();
    renderLogs({ force: true });
  }
  function initLogsControls() {
    var levelSel = byId("log-filter-level");
    if (levelSel) {
      if (!levelSel.options || levelSel.options.length === 0) {
        var opts = [
          ["", "All levels"],
          ["error", "Error"],
          ["warn", "Warn"],
          ["info", "Info"],
          ["debug", "Debug"],
          ["plain", "Log"],
        ];
        for (var i = 0; i < opts.length; i++) {
          var o = el("option", null, opts[i][1]);
          o.value = opts[i][0];
          levelSel.appendChild(o);
        }
      }
      levelSel.addEventListener("change", function () {
        renderLogs({ force: true });
      });
    }
    var srcSel = byId("log-filter-source");
    if (srcSel) {
      srcSel.addEventListener("change", function () {
        renderLogs({ force: true });
      });
    }
    var search = byId("log-search");
    if (search) {
      var timer = null;
      var apply = function () {
        timer = null;
        query = String(search.value || "").trim().toLowerCase();
        renderLogs({ force: true });
      };
      var onInput = function () {
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(apply, 160);
      };
      search.addEventListener("input", onInput);
      search.addEventListener("search", onInput);
      search.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") {
          if (timer) window.clearTimeout(timer);
          apply();
        }
      });
    }
    var clear = byId("log-clear");
    if (clear) {
      clear.addEventListener("click", function () {
        clearLogs();
      });
    }
  }

  // The server process changed (meta.startedAt moved): its monotonic line ids start over, so old
  // dedupe keys and buffered lines belong to the previous process. While paused, the frozen view
  // stays on screen; only the live ring is reset before the replay is buffered into it.
  function resetLogState() {
    logBuf = [];
    seenIds.clear();
    mutedIds.clear();
    pendingNew = 0;
    if (!paused) {
      pauseCutoffKey = null;
      frozenBuf = null;
    }
    updatePauseButton();
    updateCounts();
    if (!paused && currentRoute === "logs") safe(function () { renderLogs({ force: true }); });
  }

  // ---------- network ----------
  function kvRow(label, value) {
    var row = el("div", "kv-row");
    row.appendChild(el("span", "kv-label", label));
    row.appendChild(el("span", "kv-value mono", value));
    return row;
  }
  function ifaceCard(iface) {
    var card = el("article", "card iface-card");
    card.appendChild(el("h3", "iface-name", txt(iface.name)));
    var addrs = Array.isArray(iface.addresses) ? iface.addresses.filter(Boolean) : [];
    var list = el("ul", "iface-addrs");
    if (!addrs.length) list.appendChild(el("li", "empty", "No addresses"));
    for (var i = 0; i < addrs.length; i++) {
      var a = addrs[i];
      var li = el("li", "iface-addr");
      var bits = [];
      if (a.family !== null && a.family !== undefined && a.family !== "") bits.push(String(a.family));
      if (a.address !== null && a.address !== undefined && a.address !== "") bits.push(String(a.address));
      li.appendChild(el("span", "mono", bits.length ? bits.join(" ") : DASH));
      if (a.internal) {
        li.appendChild(document.createTextNode(" "));
        li.appendChild(el("span", "badge badge-loopback", "loopback"));
      }
      list.appendChild(li);
    }
    card.appendChild(list);
    var kv = el("div", "iface-kv");
    kv.appendChild(kvRow("Receive", fmtRate(iface.rxBps) + " \u00b7 " + fmtBytes(iface.rxBytes) + " total"));
    kv.appendChild(kvRow("Send", fmtRate(iface.txBps) + " \u00b7 " + fmtBytes(iface.txBytes) + " total"));
    card.appendChild(kv);
    return card;
  }
  function renderNetwork() {
    if (!snapshot) return;
    var net = snapshot.network || {};
    var ifaces = Array.isArray(net.interfaces) ? net.interfaces.filter(Boolean) : [];
    var ifaceBox = byId("net-ifaces");
    if (ifaceBox) {
      ifaceBox.textContent = "";
      if (!ifaces.length) ifaceBox.appendChild(el("p", "empty", "No network interfaces reported."));
      for (var i = 0; i < ifaces.length; i++) ifaceBox.appendChild(ifaceCard(ifaces[i]));
    }
    var ports = Array.isArray(net.ports) ? net.ports.filter(Boolean) : [];
    var ptbody = ensureTable(byId("net-ports"), NET_PORT_COLS);
    if (ptbody) {
      ptbody.textContent = "";
      if (!ports.length) ptbody.appendChild(emptyRow(NET_PORT_COLS.length, "No listening ports reported."));
      for (var p = 0; p < ports.length; p++) {
        var port = ports[p];
        var isPub = Boolean(port.public);
        var tr = document.createElement("tr");
        if (isPub) tr.className = "is-public";
        tr.appendChild(td(fmtAddr(port.addr, port.port), "mono"));
        tr.appendChild(td(txt(port.proto)));
        var expCell = document.createElement("td");
        expCell.appendChild(el("span", isPub ? "badge badge-public" : "badge badge-loopback", isPub ? "public" : "loopback"));
        tr.appendChild(expCell);
        tr.appendChild(td(txt(port.process)));
        tr.appendChild(td(txt(port.pid), "mono num"));
        ptbody.appendChild(tr);
      }
    }
    var connBox = byId("net-conn-summary");
    if (connBox) {
      var c = net.connections || {};
      connBox.textContent = "";
      var grid = el("div", "conn-grid");
      var cells = [
        ["TCP", c.tcp],
        ["UDP", c.udp],
        ["Established", c.established],
        ["Total", c.total],
      ];
      for (var s = 0; s < cells.length; s++) {
        var cell = el("div", "conn-cell");
        cell.appendChild(el("span", "conn-num", fmtInt(cells[s][1])));
        cell.appendChild(el("span", "conn-label", cells[s][0]));
        grid.appendChild(cell);
      }
      connBox.appendChild(grid);
    }
    var remBox = byId("net-remotes");
    if (remBox) {
      var conns = net.connections || {};
      var top = Array.isArray(conns.top) ? conns.top.filter(Boolean) : [];
      var rows = [];
      for (var r = 0; r < top.length; r++) {
        var item = top[r];
        var count = item.count;
        rows.push(
          miniRow(
            [
              el("span", "mono mini-main", fmtAddr(item.remoteAddr, item.remotePort)),
              el("span", "chip chip-state", txt(item.state)),
            ],
            fmtInt(count) + " " + plural(count, "connection", "connections")
          )
        );
      }
      renderMiniList(remBox, rows, "No remote peers reported.");
    }
  }

  // ---------- processes ----------
  function renderProcesses() {
    if (!snapshot) return;
    var procs = Array.isArray(snapshot.processes) ? snapshot.processes.filter(Boolean) : [];
    var procEmpty = byId("proc-empty");
    if (procEmpty) {
      procEmpty.hidden = procs.length > 0;
      if (!procs.length) procEmpty.textContent = "No processes reported.";
    }
    var tbody = byId("proc-rows");
    if (tbody) {
      tbody.textContent = "";
      if (!procs.length && !procEmpty) {
        tbody.appendChild(emptyRow(PROC_COLS.length, "No processes reported."));
      }
      for (var i = 0; i < procs.length; i++) {
        var p = procs[i];
        var tr = document.createElement("tr");
        tr.appendChild(td(txt(p.pid), "mono num"));
        tr.appendChild(td(txt(p.name), "proc-name"));
        tr.appendChild(td(txt(p.user)));
        tr.appendChild(td(fmtPct(p.cpuPct, 1), "mono num"));
        tr.appendChild(td(fmtPct(p.memPct, 1), "mono num"));
        tr.appendChild(td(fmtBytes(p.rssBytes), "mono num"));
        tr.appendChild(td(txt(p.elapsed), "mono"));
        var cmd = p.command === null || p.command === undefined || p.command === "" ? null : String(p.command);
        var cmdCell = td(cmd === null ? DASH : truncate(cmd, 180), "mono proc-cmd");
        if (cmd !== null) cmdCell.title = cmd;
        tr.appendChild(cmdCell);
        tbody.appendChild(tr);
      }
    }
    var note = byId("proc-note");
    if (note) {
      if (procNoteText === null) procNoteText = note.textContent || "";
      note.textContent = procs.length
        ? "Showing " + procs.length + " " + plural(procs.length, "process", "processes") + ", highest CPU first. A dash means the value is not available on this platform; CPU can pass 100% on multi-core hosts."
        : "No processes reported.";
    }
  }

  // ---------- databases ----------
  function dbStat(label, value) {
    var cell = el("div", "db-stat");
    cell.appendChild(el("span", "db-stat-label", label));
    cell.appendChild(el("span", "db-stat-value mono", value));
    return cell;
  }
  function dbCard(db) {
    var ok = Boolean(db.ok);
    var card = el("article", "db-card " + (ok ? "db-ok" : "db-bad"));
    card.dataset.ok = ok ? "true" : "false";
    if (db.id !== undefined && db.id !== null) card.dataset.id = String(db.id);
    var head = el("div", "db-head");
    head.appendChild(el("h3", "db-name", txt(db.name)));
    head.appendChild(el("span", ok ? "chip chip-ok" : "chip chip-error", ok ? "ok" : "error"));
    card.appendChild(head);
    card.appendChild(el("p", "db-path mono", txt(db.path)));
    var tables = Array.isArray(db.tables) ? db.tables.filter(Boolean) : [];
    var pages = db.pageCount;
    var freePages = db.freelistCount;
    var freeText = fmtInt(freePages);
    if (isNum(freePages) && isNum(pages) && pages > 0) {
      freeText += " (" + ((freePages / pages) * 100).toFixed(1) + "%)";
    }
    var stats = el("div", "db-stats");
    stats.appendChild(dbStat("Size", fmtBytes(db.sizeBytes)));
    stats.appendChild(dbStat("WAL", fmtBytes(db.walBytes)));
    stats.appendChild(dbStat("SHM", fmtBytes(db.shmBytes)));
    stats.appendChild(dbStat("Pages", fmtInt(pages)));
    stats.appendChild(dbStat("Page size", fmtBytes(db.pageSize)));
    stats.appendChild(dbStat("Free pages", freeText));
    card.appendChild(stats);
    if (db.error !== undefined && db.error !== null && db.error !== "") {
      card.appendChild(el("p", "db-error", String(db.error)));
    }
    var section = el("div", "db-tables");
    var tcount = tables.length;
    section.appendChild(el("h4", "db-tables-heading", "Tables (" + tcount + ")"));
    if (!tables.length) {
      section.appendChild(el("p", "empty", ok ? "No tables in this database." : "Tables could not be read."));
    } else {
      var maxRows = 0;
      for (var m = 0; m < tables.length; m++) {
        var r = tables[m].rows;
        if (isNum(r) && r > maxRows) maxRows = r;
      }
      var ul = el("ul", "db-table-list");
      for (var t = 0; t < tables.length; t++) {
        var tb = tables[t];
        var rows = tb.rows;
        var cols = tb.columns;
        var li = el("li", "db-table");
        var line = el("div", "db-table-head");
        line.appendChild(el("span", "db-table-name mono", txt(tb.name)));
        line.appendChild(
          el(
            "span",
            "db-table-meta mono",
            (isNum(rows) ? fmtInt(rows) : DASH) + " " + plural(rows, "row", "rows") + " \u00b7 " + fmtInt(cols) + " " + plural(cols, "col", "cols")
          )
        );
        li.appendChild(line);
        var bar = el("div", "db-bar");
        bar.setAttribute("aria-hidden", "true");
        var fill = el("span", "db-bar-fill");
        var pct = 0;
        if (isNum(rows) && rows > 0 && maxRows > 0) {
          pct = (rows / maxRows) * 100;
          if (pct < 1.5) pct = 1.5;
        }
        fill.style.width = pct.toFixed(1) + "%";
        bar.appendChild(fill);
        if (maxRows > 0 && isNum(rows)) bar.title = pct.toFixed(pct >= 10 ? 0 : 1) + "% of the largest table";
        li.appendChild(bar);
        ul.appendChild(li);
      }
      section.appendChild(ul);
    }
    card.appendChild(section);
    return card;
  }
  function renderDatabases() {
    if (!snapshot) return;
    var dbs = Array.isArray(snapshot.dbs) ? snapshot.dbs.filter(Boolean) : [];
    var list = byId("db-list");
    var empty = byId("db-empty");
    if (empty) {
      empty.hidden = dbs.length > 0;
      if (!dbs.length) empty.textContent = "No SQLite databases are being watched. Start mothlight with --db <path> to inspect one read-only.";
    }
    if (!list) return;
    list.textContent = "";
    if (!dbs.length) {
      if (!empty) list.appendChild(el("p", "empty", "No SQLite databases are being watched."));
      return;
    }
    for (var i = 0; i < dbs.length; i++) list.appendChild(dbCard(dbs[i]));
  }

  // ---------- about ----------
  function aboutSection(heading, nodes) {
    var section = el("section", "about-section");
    section.appendChild(el("h3", "about-heading", heading));
    for (var i = 0; i < nodes.length; i++) section.appendChild(nodes[i]);
    return section;
  }
  function renderAbout() {
    if (!snapshot) return;
    var meta = snapshot.meta || {};
    setText("version-text", meta.version ? String(meta.version) : DASH);
    var box = byId("about-content");
    if (!box) return;
    var errs = Array.isArray(snapshot.errors) ? snapshot.errors.filter(Boolean) : [];
    var sigParts = [
      meta.version, meta.hostname, meta.mode, meta.platform, meta.release, meta.arch, meta.node,
      meta.intervalMs, meta.historySize, meta.startedAt, meta.remote, meta.readOnly,
    ];
    for (var e = 0; e < errs.length; e++) sigParts.push(txt(errs[e].component) + ": " + txt(errs[e].message));
    var sig = sigParts.join("\u0001");
    if (sig === aboutSig && box.firstChild) {
      if (aboutUptime) aboutUptime.textContent = fmtDuration((snapshot.system || {}).uptimeSec);
      return;
    }
    aboutSig = sig;
    box.textContent = "";
    box.appendChild(
      aboutSection("Hold a light up to your server", [
        el(
          "p",
          null,
          "mothlight is a single-file, zero-dependency window into what a machine is doing right now: live logs, listening ports and connections, CPU, memory, disks, network, processes and SQLite databases, plus a short list of plain-language observations computed by simple rules."
        ),
        el(
          "p",
          null,
          "It is one file you can copy to any server and run with Node.js 22.5 or newer. No npm install, no cloud, no account, no telemetry, no metrics database."
        ),
      ])
    );
    box.appendChild(
      aboutSection("Read-only by design", [
        el(
          "p",
          null,
          "mothlight never writes to your logs or databases. Log files are only read, SQLite databases are opened read-only, and this page only reads from the local server. Nothing here changes the machine."
        ),
        el(
          "p",
          null,
          "It listens on localhost by default. Binding to any other address requires a token, and every page and API response is served from this one process."
        ),
      ])
    );
    var pre = el("pre", "about-cli");
    pre.appendChild(el("code", null, CLI_EXAMPLES));
    box.appendChild(aboutSection("Command line examples", [pre]));

    var dl = el("dl", "about-facts");
    var facts = [
      ["Host", txt(meta.hostname)],
      ["Mode", txt(meta.mode)],
      ["Platform", [meta.platform, meta.release, meta.arch].filter(Boolean).join(" ") || DASH],
      ["Node", txt(meta.node)],
      ["Version", txt(meta.version)],
      ["Sampling interval", isNum(meta.intervalMs) ? meta.intervalMs + " ms" : DASH],
      ["History", isNum(meta.historySize) ? meta.historySize + " samples" : DASH],
      ["Started", fmtDateTime(meta.startedAt)],
      ["Uptime", fmtDuration((snapshot.system || {}).uptimeSec)],
      ["Access", meta.remote ? "token required" : "localhost"],
      ["Read-only", meta.readOnly === false ? "no" : "yes"],
    ];
    for (var i = 0; i < facts.length; i++) {
      var row = el("div", "about-fact");
      row.appendChild(el("dt", null, facts[i][0]));
      var val = el("dd", null, facts[i][1]);
      val.style.margin = "0";
      if (facts[i][0] === "Uptime") aboutUptime = val;
      row.appendChild(val);
      dl.appendChild(row);
    }
    box.appendChild(aboutSection("This instance", [dl]));
  }

  // ---------- rendering orchestration ----------
  function renderAll() {
    if (!snapshot) return;
    safe(renderHeader);
    // The About view is mostly static, so fill it (and #version-text) as soon as a snapshot
    // arrives instead of waiting for the reader to open that tab.
    safe(renderAbout);
    safe(function () {
      updateLogSources(snapshot);
    });
    safe(updateCounts);
    // Only the visible view is rendered: applyRoute renders a view when it is opened, and
    // every snapshot refreshes whichever view is on screen.
    safe(function () {
      renderRoute(currentRoute);
    });
  }
  function renderRoute(route, opts) {
    if (!snapshot) return;
    if (route === "pulse") renderPulse();
    else if (route === "network") renderNetwork();
    else if (route === "processes") renderProcesses();
    else if (route === "databases") renderDatabases();
    else if (route === "about") renderAbout();
    else if (route === "logs") {
      updateLogSources(snapshot);
      // Opening the view jumps to the newest line; routine snapshot refreshes follow the tail
      // only while the reader is already near the bottom (see renderLogs).
      renderLogs({ force: Boolean(opts && opts.force) });
    }
  }

  // ---------- routing ----------
  // Routing hashes are "#/<view>" (what this router writes) and, for older anchors, "#<view>".
  // Anything else — the skip link's "#main", a stray fragment — is not a route.
  function isRouteHash(hash) {
    var m = /^#\/?([a-z]+)\/?$/i.exec(String(hash || ""));
    return Boolean(m) && VIEWS.indexOf(m[1].toLowerCase()) >= 0;
  }
  function parseRoute(hash) {
    var h = hash === undefined ? window.location.hash : hash;
    var m = /^#\/?([a-z]+)\/?$/i.exec(String(h || ""));
    var r = m ? m[1].toLowerCase() : "pulse";
    return VIEWS.indexOf(r) >= 0 ? r : "pulse";
  }
  function applyRoute(route) {
    if (VIEWS.indexOf(route) < 0) route = "pulse";
    var previousRoute = lastRoute;
    lastRoute = route;
    currentRoute = route;
    var wantHash = "#/" + route;
    if (window.location.hash !== wantHash) {
      try {
        window.history.replaceState(null, "", wantHash);
      } catch (_) {
        /* ignore */
      }
    }
    for (var i = 0; i < VIEWS.length; i++) {
      var view = byId("view-" + VIEWS[i]);
      if (!view) continue;
      var active = VIEWS[i] === route;
      view.hidden = !active;
      view.classList.toggle("active", active);
      view.classList.toggle("is-active", active);
    }
    var links = document.querySelectorAll("#nav a[data-view], .topbar-actions a.about-link[data-view]");
    for (var l = 0; l < links.length; l++) {
      var link = links[l];
      var isCurrent = link.getAttribute("data-view") === route;
      // About is reachable from both the rail and the top bar. The top-bar shortcut carries
      // aria-current (it is the control visible at every width), while the rail copy is only
      // styled as quieted by the stylesheet while the top-bar link is current; two elements
      // claiming aria-current="page" for the same page is a duplicate for assistive tech.
      if (link.classList.contains("nav-link-about")) isCurrent = false;
      if (isCurrent) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    // Opening another section starts at its top, not at the outer scroll position left behind
    // by the previous (possibly much longer) view. The initial load keeps the browser's position.
    if (previousRoute !== null && previousRoute !== route && typeof window.scrollTo === "function") {
      try {
        window.scrollTo(0, 0);
      } catch (_) {
        /* ignore */
      }
    }
    if (route === "logs") safe(function () { renderRoute("logs", { force: true }); });
    else if (route === "pulse") {
      safe(function () { renderRoute("pulse"); });
      if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(function () { safe(drawAllSparks); });
      else safe(drawAllSparks);
    } else safe(function () { renderRoute(route); });
  }

  // ---------- SSE ----------
  function onLogsEvent(ev) {
    var data = null;
    try {
      data = JSON.parse(ev.data);
    } catch (_) {
      return;
    }
    var lines = Array.isArray(data) ? data : data && Array.isArray(data.lines) ? data.lines : [];
    if (!lines.length) return;
    if (awaitingReplay) {
      for (var i = 0; i < lines.length; i++) {
        if (!lines[i] || typeof lines[i] !== "object") continue;
        replayLines.push(lines[i]);
        if (replayLines.length > REPLAY_MAX) replayLines.shift();
      }
      return;
    }
    safe(function () { addLines(lines); });
  }
  function cancelReplay() {
    awaitingReplay = false;
    replayLines = [];
    if (replayTimer) {
      window.clearTimeout(replayTimer);
      replayTimer = null;
    }
  }
  function takeReplay() {
    if (!awaitingReplay) return null;
    var lines = replayLines;
    cancelReplay();
    return lines;
  }
  function onSnapshotEvent(ev) {
    var data = null;
    try {
      data = JSON.parse(ev.data);
    } catch (_) {
      return;
    }
    if (!data || typeof data !== "object") return;
    var meta = data.meta || {};
    var startedAt = meta.startedAt === undefined || meta.startedAt === null ? null : String(meta.startedAt);
    var restarted = hasSnapshot && startedAt !== null && currentStartedAt !== null && startedAt !== currentStartedAt;
    var replay = takeReplay();
    if (replay) {
      if (restarted) resetLogState();
      if (replay.length) safe(function () { addLines(replay); });
    }
    if (startedAt !== null) currentStartedAt = startedAt;
    hasSnapshot = true;
    if (paused) {
      // Keep the latest snapshot for resume, but do not touch any rendered view yet.
      pendingSnapshot = data;
      pendingSnapshotAt = Date.now();
      return;
    }
    snapshot = data;
    snapReceivedAt = Date.now();
    safe(renderAll);
  }
  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = window.setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, 4000);
  }
  function connect() {
    if (typeof window.EventSource === "undefined") {
      setConn("down");
      return;
    }
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      try {
        eventSource.close();
      } catch (_) {
        /* ignore */
      }
      eventSource = null;
    }
    var source = null;
    try {
      source = new window.EventSource("/api/stream");
    } catch (_) {
      setConn("down");
      scheduleReconnect();
      return;
    }
    eventSource = source;
    source.onopen = function () {
      if (eventSource !== source) return;
      var reconnected = conn === "down" && hasSnapshot;
      if (reconnected) {
        cancelReplay();
        awaitingReplay = true;
        replayLines = [];
        // Fallback: if the snapshot never arrives, show the replayed lines anyway.
        replayTimer = window.setTimeout(function () {
          replayTimer = null;
          if (!awaitingReplay || eventSource !== source) return;
          var late = takeReplay();
          if (late && late.length) safe(function () { addLines(late); });
        }, 2500);
      }
      setConn("live");
    };
    source.onerror = function () {
      if (eventSource !== source) return;
      cancelReplay();
      setConn("down");
      // EventSource reconnects by itself while CONNECTING; if the browser gave up (CLOSED), retry.
      if (source.readyState === 2) scheduleReconnect();
    };
    source.addEventListener("logs", onLogsEvent);
    source.addEventListener("snapshot", onSnapshotEvent);
  }

  // ---------- boot ----------
  function init() {
    document.title = "mothlight";
    var note = byId("proc-note");
    if (note) procNoteText = note.textContent || "";
    var totalCount = byId("count-total");
    if (totalCount) totalCount.title = "All buffered lines, including debug and plain";
    var countBox = byId("log-counts");
    if (countBox) countBox.title = "Counts cover every buffered line, not just the rows a filter shows.";
    initPause();
    initLogsControls();
    initSparkObserver();
    updateCounts();
    updateUpdatedAt();
    updateLive();
    applyRoute(parseRoute());
    window.addEventListener("hashchange", function () {
      // In-page anchors such as the skip link (#main) are not routes.
      var hash = String(window.location.hash || "");
      if (!isRouteHash(hash)) return;
      applyRoute(parseRoute(hash));
    });
    window.addEventListener("resize", function () {
      safe(drawAllSparks);
    });
    window.setInterval(function () {
      safe(tickAges);
    }, 1000);
    connect();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
