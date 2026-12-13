/*
 * APC UPS page for Cockpit: live status and line-voltage chart.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Security notes:
 *  - Commands run through cockpit.spawn() with fixed argument arrays and no
 *    shell. The only variable arguments are log file names, which must match
 *    a strict pattern (see pickFiles, pickEventFiles) and are passed after "--".
 *  - The HTML report is built by buildExportHtml, which escapes every value.
 *  - All text from the system is written with textContent, never innerHTML.
 *  - Runs as the logged-in user: reading the logs needs the "apclog" group.
 */

import {
    DAY_MS, LiveFeed, MAX_RANGE_MS, Series, buildExportHtml, cutDurationText, dragRange, envelope,
    eventTable, formatStamp, gapMs, outageThreshold, parseEvents, parseLimits, parseStatus, pickEventFiles,
    pickFiles, preciseDuration, presetRange, rangeStats, reportName, timeTicks, valueRange, xToTime,
} from "./linev-core.js";

const _ = cockpit.gettext;

const APCACCESS = "/usr/sbin/apcaccess";
const LOG_DIR = "/var/log";
const LOG_FILE = LOG_DIR + "/apcupsd.linev";
const SYSCONFIG = "/etc/sysconfig/apcupsd-linev";
const STATUS_INTERVAL_MS = 5000;
const MAX_EXPORT_RECORDS = 100000;
// The report is read on paper or another machine: fixed light colours and size.
const EXPORT_SIZE = { width: 1600, height: 600, key: 30 };
const EXPORT_COLORS = {
    line: "#0066cc", danger: "#c9190b", grid: "#d2d2d2", text: "#151515", subtle: "#4f5255",
    background: "#ffffff",
};
const MARKS = { cut: "\u25a0", low: "\u25bc", high: "\u25b2", event: "\u25c6" };

const $ = id => document.getElementById(id);

function showError(prefix, message) {
    $(prefix + "-error-text").textContent = message;
    $(prefix + "-error").classList.toggle("ups-hidden", !message);
}

/* ---------------------------------------------------------------- tabs */

const tabs = [
    { tab: $("tab-status"), panel: $("panel-status") },
    { tab: $("tab-linev"), panel: $("panel-linev") },
];
let activeTab = "tab-status";

function selectTab(id) {
    activeTab = id;
    for (const { tab, panel } of tabs) {
        const on = tab.id === id;
        tab.setAttribute("aria-selected", String(on));
        tab.parentElement.classList.toggle("pf-m-current", on);
        panel.classList.toggle("ups-hidden", !on);
    }
    if (id === "tab-status")
        refreshStatus();
    else
        chart.resize();
}

for (const { tab } of tabs)
    tab.addEventListener("click", () => selectTab(tab.id));

/* -------------------------------------------------------------- status */

const STATUS_FIELDS = [
    ["STATUS", _("Status")],
    ["LINEV", _("Line voltage")],
    ["LOADPCT", _("Load")],
    ["BCHARGE", _("Battery charge")],
    ["TIMELEFT", _("Runtime left")],
    ["BATTV", _("Battery voltage")],
    ["LOTRANS", _("Low transfer voltage")],
    ["HITRANS", _("High transfer voltage")],
    ["LASTXFER", _("Last transfer reason")],
    ["NUMXFERS", _("Transfers")],
    ["TONBATT", _("Time on battery")],
    ["SERIALNO", _("Serial number")],
];

function setDescriptionList(dl, items) {
    const groups = items.map(([term, value]) => {
        const group = document.createElement("div");
        group.className = "pf-v6-c-description-list__group";
        const dt = document.createElement("dt");
        dt.className = "pf-v6-c-description-list__term";
        const t = document.createElement("span");
        t.className = "pf-v6-c-description-list__text";
        t.textContent = term;
        dt.append(t);
        const dd = document.createElement("dd");
        dd.className = "pf-v6-c-description-list__description";
        const d = document.createElement("div");
        d.className = "pf-v6-c-description-list__text";
        d.textContent = value;
        dd.append(d);
        group.append(dt, dd);
        return group;
    });
    dl.replaceChildren(...groups);
}

let statusBusy = false;

function refreshStatus() {
    if (statusBusy || document.hidden || activeTab !== "tab-status")
        return;
    statusBusy = true;
    Promise.resolve(cockpit.spawn([APCACCESS, "status"], { err: "message" }))
            .then(text => {
                const fields = parseStatus(text);
                $("ups-model").textContent = fields.get("MODEL") || _("APC UPS");
                setDescriptionList($("status-fields"),
                                   STATUS_FIELDS.filter(([key]) => fields.has(key))
                                           .map(([key, label]) => [label, fields.get(key)]));
                $("status-raw").textContent = text;
                $("status-updated").textContent = cockpit.format(_("Updated $0"), new Date().toLocaleTimeString());
                showError("status", "");
            })
            .catch(ex => showError("status", cockpit.format(_("Cannot read UPS status: $0"), ex.message || String(ex))))
            .finally(() => { statusBusy = false });
}

/* ------------------------------------------------------------- chart */

const chart = (() => {
    const canvas = $("chart");
    const tip = $("chart-tip");
    const pad = { left: 52, right: 64, top: 22, bottom: 28 };
    let view = null; // { series, from, to, end, limits, rows }
    let geom = null;

    const rootStyle = () => getComputedStyle(document.documentElement);
    const css = name => rootStyle().getPropertyValue(name)
            .trim();

    function pad2(n) { return String(n).padStart(2, "0") }

    function tickLabel(t, step) {
        const d = new Date(t);
        if (step >= DAY_MS)
            return d.toLocaleDateString();
        const hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
        if (d.getHours() === 0 && d.getMinutes() === 0)
            return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
        return step < 60e3 ? hm + ":" + pad2(d.getSeconds()) : hm;
    }

    // Power cuts and unmeasured time behind the line; a marker row above it.
    function drawRows(ctx, rows, x, plotW, plotH, colors) {
        const span = (a, b) => {
            const left = Math.max(pad.left, x(a));
            const right = Math.min(pad.left + plotW, x(b));
            return right < left ? null : [left, Math.max(2, right - left)];
        };
        const shade = (a, b) => {
            const s = span(a, b);
            if (!s)
                return;
            ctx.save();
            ctx.globalAlpha = 0.25;
            ctx.fillStyle = colors.danger;
            ctx.fillRect(s[0], pad.top, s[1], plotH);
            ctx.restore();
        };
        const hatch = (a, b) => {
            const s = span(a, b);
            if (!s)
                return;
            ctx.save();
            ctx.beginPath();
            ctx.rect(s[0], pad.top, s[1], plotH);
            ctx.clip();
            ctx.strokeStyle = colors.subtle;
            ctx.globalAlpha = 0.6;
            ctx.beginPath();
            for (let p = s[0] - plotH; p < s[0] + s[1]; p += 8) {
                ctx.moveTo(p, pad.top + plotH);
                ctx.lineTo(p + plotH, pad.top);
            }
            ctx.stroke();
            ctx.restore();
        };
        for (const row of rows) {
            if (row.class === "unmeasured") {
                hatch(row.start, row.end);
            } else if (row.class === "cut") {
                // shaded while known to be off; hatched while it is not known
                shade(row.start, row.exact ? row.end : row.lastSeenOff);
                if (!row.exact && row.end !== null)
                    hatch(row.lastSeenOff, row.end);
            }
        }
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        for (const row of rows) {
            const at = x(row.start);
            if (!MARKS[row.class] || at < pad.left || at > pad.left + plotW)
                continue;
            ctx.fillStyle = row.class === "event" ? colors.line : colors.danger;
            ctx.fillText(MARKS[row.class], at, pad.top - 3);
        }
    }

    // Draw the whole chart into a context of w x h CSS pixels.
    function paintChart(ctx, w, h, data, colors, fontFamily) {
        const { series, from, to, end, limits, rows } = data;
        const plotW = Math.max(1, Math.floor(w - pad.left - pad.right));
        const plotH = Math.max(1, h - pad.top - pad.bottom);
        const stats = rangeStats(series, from, to, end, limits);
        const yr = valueRange(stats, limits);
        const x = t => pad.left + (t - from) / (to - from) * plotW;
        const y = v => pad.top + (yr.hi - v) / (yr.hi - yr.lo) * plotH;
        ctx.font = "12px " + fontFamily;
        ctx.lineWidth = 1;
        drawRows(ctx, rows, x, plotW, plotH, colors);

        // value grid
        const vStep = yr.hi - yr.lo > 60 ? 10 : 5;
        ctx.fillStyle = colors.subtle;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        for (let v = yr.lo; v <= yr.hi; v += vStep) {
            ctx.strokeStyle = colors.grid;
            ctx.beginPath();
            ctx.moveTo(pad.left, Math.round(y(v)) + 0.5);
            ctx.lineTo(pad.left + plotW, Math.round(y(v)) + 0.5);
            ctx.stroke();
            ctx.fillText(v + " V", pad.left - 6, y(v));
        }

        // time ticks
        const { step, ticks } = timeTicks(from, to, Math.max(2, Math.floor(plotW / 90)));
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        for (const t of ticks) {
            const tx = Math.round(x(t)) + 0.5;
            ctx.strokeStyle = colors.grid;
            ctx.beginPath();
            ctx.moveTo(tx, pad.top + plotH);
            ctx.lineTo(tx, pad.top + plotH + 4);
            ctx.stroke();
            ctx.fillText(tickLabel(t, step), tx, pad.top + plotH + 7);
        }

        // nominal and limit lines
        const hline = (v, color, dash, label) => {
            ctx.save();
            ctx.strokeStyle = color;
            ctx.setLineDash(dash);
            ctx.beginPath();
            ctx.moveTo(pad.left, Math.round(y(v)) + 0.5);
            ctx.lineTo(pad.left + plotW, Math.round(y(v)) + 0.5);
            ctx.stroke();
            ctx.restore();
            if (label) {
                ctx.fillStyle = color;
                ctx.textAlign = "left";
                ctx.textBaseline = "middle";
                ctx.fillText(label, pad.left + plotW + 6, y(v));
            }
        };
        hline(limits.nominal, colors.subtle, [1, 3], "");
        hline(limits.max, colors.danger, [6, 4], limits.max.toFixed(1) + " V");
        hline(limits.min, colors.danger, [6, 4], limits.min.toFixed(1) + " V");

        // data: one column per pixel, keeping every spike
        const env = envelope(series, from, to, end, plotW);
        const paint = color => {
            ctx.fillStyle = color;
            for (let c = 0; c < plotW; c++) {
                if (Number.isNaN(env.lo[c]))
                    continue;
                let top = y(env.hi[c]);
                let bottom = y(env.lo[c]);
                if (c > 0 && !Number.isNaN(env.last[c - 1])) { // step riser
                    top = Math.min(top, y(env.last[c - 1]));
                    bottom = Math.max(bottom, y(env.last[c - 1]));
                }
                ctx.fillRect(pad.left + c, top - 1, 1, Math.max(2, bottom - top + 2));
            }
        };
        // readings below the axis (power cuts) stay inside the plot
        ctx.save();
        ctx.beginPath();
        ctx.rect(pad.left, pad.top, plotW, plotH);
        ctx.clip();
        paint(colors.line);
        // repaint the parts beyond the limits in the danger colour
        for (const [top, bottom] of [[pad.top, y(limits.max)], [y(limits.min), pad.top + plotH]]) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(pad.left, top, plotW, Math.max(0, bottom - top));
            ctx.clip();
            paint(colors.danger);
            ctx.restore();
        }
        ctx.restore();
        return { stats, plotW };
    }

    /** PNG of the current view at a fixed size, with its own key. */
    function exportPng() {
        const { width, height, key } = EXPORT_SIZE;
        const out = document.createElement("canvas");
        out.width = width;
        out.height = height + key;
        const ctx = out.getContext("2d");
        ctx.fillStyle = EXPORT_COLORS.background;
        ctx.fillRect(0, 0, out.width, out.height);
        paintChart(ctx, width, height, view, EXPORT_COLORS, "sans-serif");
        ctx.fillStyle = EXPORT_COLORS.text;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText([
            _("Line: voltage (red outside limits)"), _("Dashed: limits"),
            MARKS.cut + " " + _("Power cut (shaded)"), _("Hatched: not measured"),
            MARKS.low + " " + _("Below limit"), MARKS.high + " " + _("Above limit"),
            MARKS.event + " " + _("UPS event"),
        ].join("     "), pad.left, height + key / 2);
        return out.toDataURL("image/png");
    }

    function draw() {
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.clientWidth;
        const h = canvas.clientHeight;
        if (!w || !h)
            return;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        const ctx = canvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        if (!view)
            return;

        const { from, to, limits } = view;
        const colors = {
            line: css("--ups-line"),
            danger: css("--ups-danger"),
            grid: css("--ups-grid"),
            text: css("--ups-text"),
            subtle: css("--ups-subtle"),
        };
        const { stats, plotW } = paintChart(ctx, w, h, view, colors, getComputedStyle(document.body).fontFamily);
        geom = { left: pad.left, width: plotW, from, to };

        canvas.setAttribute("aria-label", cockpit.format(_("Line voltage from $0 to $1"),
                                                         new Date(from).toLocaleString(), new Date(to).toLocaleString()));
        showStats(stats, limits);
    }

    function showStats(stats, limits) {
        setDescriptionList($("linev-stats"), [
            ...summaryItems(stats, view.rows),
            [_("Records"), String(stats.records)],
            [_("Skipped lines"), String(view.series.malformed)],
        ]);
        const range = limits.min.toFixed(1) + "–" + limits.max.toFixed(1);
        $("legend-limits").textContent = limits.isDefault
            ? cockpit.format(_("Limits $0 V (UK statutory default)"), range)
            : cockpit.format(_("Limits $0 V (configured)"), range);
        $("legend-nominal").textContent = cockpit.format(_("$0 V nominal"), limits.nominal.toFixed(0));
    }

    function hover(ev) {
        if (!view || !geom)
            return;
        const rect = canvas.getBoundingClientRect();
        const px = ev.clientX - rect.left;
        if (xToTime(px, geom) === null) {
            tip.classList.add("ups-hidden");
            return;
        }
        const t = xToTime(px, geom);
        const i = view.series.indexAt(t);
        if (i < 0 || t > view.end) {
            tip.classList.add("ups-hidden");
            return;
        }
        const value = view.series.after[i];
        tip.textContent = new Date(t).toLocaleString() + "\n" +
            (Number.isFinite(value) ? value.toFixed(1) + " V" : _("no data")) +
            "  (" + view.series.tag[i] + " " + new Date(view.series.t[i]).toLocaleTimeString() + ")";
        tip.classList.remove("ups-hidden");
        const left = Math.min(px + 12, rect.width - tip.offsetWidth - 4);
        tip.style.left = Math.max(0, left) + "px";
        tip.style.top = "8px";
    }

    canvas.addEventListener("mousemove", hover);
    canvas.addEventListener("mouseleave", () => tip.classList.add("ups-hidden"));
    new ResizeObserver(() => draw()).observe(canvas);
    // redraw when the theme changes
    new MutationObserver(() => draw()).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return {
        show(v) { view = v; draw() },
        resize: draw,
        exportPng,
        get view() { return view },
        get geom() { return geom },
    };
})();

const volts = n => (Number.isFinite(n) ? n.toFixed(1) + " V" : "—");

// The figures shown under the chart and in the report's summary.
function summaryItems(stats, rows) {
    const cuts = rows.filter(r => r.class === "cut");
    return [
        [_("Minimum"), volts(stats.min)],
        [_("Maximum"), volts(stats.max)],
        [_("Outside limits"), cockpit.format(_("$0 times, $1 in total"), stats.excursions, preciseDuration(stats.outMs))],
        [_("Power cuts"), cuts.length ? cuts.map(cutDurationText).join("; ") : "0"],
        [_("Not measured"), preciseDuration(stats.unmeasuredMs)],
        [_("Comms lost"), String(stats.commLost)],
    ];
}

/* ------------------------------------------------------- line voltage */

let limits = { ...parseLimits(""), gapMs: gapMs("") };
let series = new Series();
let events = []; // from apcupsd.events*
let unreadEvents = []; // event files that could not be read
let ups = new Map(); // apcaccess status, for the threshold and the report
let tableCache = { key: "", rows: [] };
let live = null; // running tail -F process
let liveFeed = null; // merges tail output into the series
let liveTimer = null;
let loadId = 0;

function toLocalInput(ms) {
    const d = new Date(ms);
    const p = n => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
        "T" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

function stopLive() {
    liveFeed = null;
    if (live) {
        live.close();
        live = null;
    }
    if (liveTimer) {
        window.clearInterval(liveTimer);
        liveTimer = null;
    }
}

function readLog(file) {
    const path = LOG_DIR + "/" + file.name;
    const argv = file.gz ? ["/usr/bin/gzip", "-dc", "--", path] : ["/usr/bin/cat", "--", path];
    return cockpit.spawn(argv, { err: "message" });
}

function accessHint(ex) {
    const msg = ex.message || String(ex);
    if (/permission denied|access-denied|not-authorized/i.test(msg + " " + (ex.problem || "")))
        return _("Your account cannot read the line-voltage logs. Ask an administrator to add you to the \"apclog\" group (usermod -aG apclog USER), then log out of Cockpit and back in.");
    return msg;
}

function refreshMonitorState() {
    cockpit.spawn(["/usr/bin/systemctl", "show", "--property=ActiveState", "--value", "apcupsd-linev.service"],
                  { err: "message" })
            .then(out => {
                const state = out.trim() || "unknown";
                $("monitor-state-text").textContent = cockpit.format(_("Monitor: $0"), state);
                $("monitor-state").classList.toggle("pf-m-green", state === "active");
                $("monitor-state").classList.toggle("pf-m-red", state !== "active");
            })
            .catch(() => { $("monitor-state-text").textContent = _("Monitor: unknown") });
}

// The table is costly over a month of data: rebuild it when the data changes,
// and at most every 10 s as live time passes.
function tableRows(from, to, end) {
    const key = [series.length, series.events.length, events.length, from, Math.floor(to / 10000)].join();
    if (key !== tableCache.key)
        tableCache = { key, rows: eventTable(series, events, from, to, end, limits) };
    return tableCache.rows;
}

function render(from, to, isLive) {
    const now = Date.now();
    const end = isLive ? now : Math.min(to, now);
    const until = isLive ? now : to;
    series.markUnmeasured(limits, end);
    chart.show({ series, from, to: until, end, limits, rows: tableRows(from, until, end) });
}

async function readEvents(names) {
    const lists = [];
    const failed = [];
    for (const file of pickEventFiles(names)) {
        try {
            lists.push(parseEvents(await readLog(file)));
        } catch (ex) {
            console.warn("cannot read " + file.name + ": " + ex.message);
            failed.push(file.name);
        }
    }
    return { found: lists.flat(), failed };
}

// Shown on the page and in the report: missing events must not pass unnoticed.
function eventWarnings() {
    return unreadEvents.length
        ? [cockpit.format(_("These UPS event files could not be read, so power events may be missing: $0"), unreadEvents.join(", "))]
        : [];
}

// fromOldest: start at the oldest record read ("All")
async function load({ fromOldest = false } = {}) {
    const id = ++loadId;
    stopLive();
    showError("linev", "");

    const isLive = $("range-live").checked;
    let from = new Date($("range-from").value).getTime();
    const to = isLive ? Date.now() : new Date($("range-to").value).getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
        showError("linev", _("Enter a valid range: From must be before To."));
        return;
    }
    if (to - from > MAX_RANGE_MS) {
        showError("linev", _("The range can be at most 32 days (the logs are kept for 31 days and today)."));
        return;
    }

    refreshMonitorState();
    // In live mode start tail *before* reading the files, holding its output
    // until the files are loaded, so nothing written in between is missed.
    const pending = [];
    if (isLive) {
        live = cockpit.spawn(["/usr/bin/tail", "-F", "-n", "0", "--", LOG_FILE], { err: "ignore" });
        live.stream(chunk => (liveFeed ? liveFeed.push(chunk) : pending.push(chunk)));
        Promise.resolve(live).catch(() => {}); // closed on reload or page exit
    }
    try {
        const listing = await cockpit.spawn(["/usr/bin/find", LOG_DIR, "-maxdepth", "1", "-name", "apcupsd.*",
            "-printf", "%f\\n"], { err: "message" });
        const names = listing.split("\n");
        const files = pickFiles(names, from, to, Date.now());
        const texts = [];
        for (const file of files)
            texts.push(await readLog(file));
        const nextEvents = await readEvents(names);
        // without it the threshold falls back to half the nominal voltage
        const status = await cockpit.spawn([APCACCESS, "status"], { err: "message" }).catch(() => "");
        if (id !== loadId)
            return; // a newer load started
        events = nextEvents.found;
        unreadEvents = nextEvents.failed;
        ups = parseStatus(status);
        limits.outage = outageThreshold(ups, limits);
        tableCache = { key: "", rows: [] };
        const next = new Series();
        for (const text of texts)
            next.addText(text.endsWith("\n") ? text : text + "\n");
        next.sort();
        series = next;
        if (fromOldest && next.length) {
            from = Math.max(from, next.t[0]);
            $("range-from").value = toLocalInput(from);
        }
        const problems = eventWarnings();
        if (!files.length)
            problems.unshift(_("No line-voltage logs found for this range."));
        showError("linev", problems.join(" "));
    } catch (ex) {
        if (id === loadId) {
            stopLive();
            showError("linev", accessHint(ex));
        }
        return;
    }

    if (isLive) {
        // Lines tail delivered that the files already had are dropped;
        // -F keeps following /var/log/apcupsd.linev across the midnight rotation.
        liveFeed = new LiveFeed(series);
        for (const chunk of pending)
            liveFeed.push(chunk);
        liveTimer = window.setInterval(() => {
            if (!document.hidden && activeTab === "tab-linev" && !selecting) {
                series.sort(); // no-op unless a record arrived out of order
                render(from, Date.now(), true);
            }
        }, 1000);
    }
    render(from, to, isLive);
    showOutageNotes();
}

// Set the inputs to a named range ending now.
function setPreset(name) {
    const now = Date.now();
    const from = presetRange(name, now);
    if (from === null)
        return false;
    $("range-from").value = toLocalInput(from);
    $("range-to").value = toLocalInput(now);
    $("range-live").checked = true;
    return true;
}

/* ------------------------------------------------- choosing on the chart */

let activeField = null; // "range-from" or "range-to": filled by the next click
let selecting = false;
let dragStart = null;
let saved = null; // inputs before changes made on the chart, for Cancel

const canvasX = ev => ev.clientX - $("chart").getBoundingClientRect().left;

function setActiveField(id) {
    activeField = id;
    for (const field of ["range-from", "range-to"])
        $(field).closest(".ups-field").classList.toggle("ups-active", field === id);
    $("range-hint").textContent = id
        ? cockpit.format(_("Click the chart to set $0, then press Plot."), id === "range-from" ? _("From") : _("To"))
        : "";
}

function rememberInputs() {
    saved ||= { from: $("range-from").value, to: $("range-to").value, live: $("range-live").checked };
    $("range-cancel").classList.remove("ups-hidden");
}

function endSelection() {
    selecting = false;
    dragStart = null;
    saved = null;
    $("range-select").setAttribute("aria-pressed", "false");
    $("chart-box").classList.remove("ups-selecting");
    $("chart-selection").classList.add("ups-hidden");
    $("range-cancel").classList.add("ups-hidden");
    setActiveField(null);
}

function cancelSelection() {
    if (saved) {
        $("range-from").value = saved.from;
        $("range-to").value = saved.to;
        $("range-live").checked = saved.live;
    }
    endSelection();
}

function showSelection(x0, x1) {
    const { left, width } = chart.geom;
    const clip = x => Math.min(Math.max(x, left), left + width);
    const box = $("chart-selection");
    box.style.left = Math.min(clip(x0), clip(x1)) + "px";
    box.style.width = Math.abs(clip(x1) - clip(x0)) + "px";
    box.classList.remove("ups-hidden");
}

$("range-select").addEventListener("click", () => {
    if (!chart.geom)
        return;
    rememberInputs();
    setActiveField(null);
    selecting = true;
    $("range-select").setAttribute("aria-pressed", "true");
    $("chart-box").classList.add("ups-selecting");
    $("range-hint").textContent = _("Drag across the chart to choose a range, then press Plot.");
});
$("range-cancel").addEventListener("click", cancelSelection);
document.addEventListener("keydown", ev => {
    if (ev.key === "Escape" && (selecting || saved))
        cancelSelection();
});

$("chart").addEventListener("pointerdown", ev => {
    if (!selecting || xToTime(canvasX(ev), chart.geom) === null)
        return;
    ev.preventDefault();
    dragStart = canvasX(ev);
    $("chart").setPointerCapture(ev.pointerId);
    showSelection(dragStart, dragStart);
});
$("chart").addEventListener("pointermove", ev => {
    if (dragStart !== null)
        showSelection(dragStart, canvasX(ev));
});
$("chart").addEventListener("pointerup", ev => {
    if (dragStart === null)
        return;
    const range = dragRange(dragStart, canvasX(ev), chart.geom);
    showSelection(dragStart, canvasX(ev));
    dragStart = null;
    if (range) {
        $("range-from").value = toLocalInput(range.from);
        $("range-to").value = toLocalInput(range.to);
        $("range-live").checked = false;
    }
});
$("chart").addEventListener("click", ev => {
    if (selecting || !activeField || !chart.geom)
        return;
    const t = xToTime(canvasX(ev), chart.geom);
    if (t === null)
        return;
    rememberInputs();
    $(activeField).value = toLocalInput(t);
    if (activeField === "range-to")
        $("range-live").checked = false;
});

for (const id of ["range-from", "range-to"])
    $(id).addEventListener("focus", () => setActiveField(id));
$("range-to").addEventListener("input", () => { $("range-live").checked = false });

$("range-live").addEventListener("change", ev => {
    if (!ev.target.checked && !$("range-to").value)
        $("range-to").value = toLocalInput(Date.now());
});
$("range-form").addEventListener("submit", ev => {
    ev.preventDefault();
    endSelection();
    load();
});
$("range-preset").addEventListener("change", ev => {
    const name = ev.target.value;
    ev.target.value = ""; // so the same choice can be made again
    endSelection();
    if (setPreset(name))
        load({ fromOldest: name === "all" });
});

/* -------------------------------------------------------------- export */

const outageNotes = new Map(); // cut start time -> note; kept only while the page is open

// Times as logged, with the UTC offset in force then.
function stamp(t) {
    const i = series.indexAt(t);
    return formatStamp(t, i >= 0 ? series.off[i] : -new Date(t).getTimezoneOffset());
}

function showOutageNotes() {
    const cuts = (chart.view?.rows ?? []).filter(r => r.class === "cut");
    const legend = $("exp-outages").querySelector("legend");
    $("exp-outages").classList.toggle("ups-hidden", !cuts.length);
    $("exp-outages").replaceChildren(legend, ...cuts.map(cut => {
        const label = document.createElement("label");
        label.className = "ups-field";
        const text = document.createElement("span");
        text.textContent = stamp(cut.start) + ", " + cutDurationText(cut);
        const input = document.createElement("input");
        input.type = "text";
        input.maxLength = 200;
        input.value = outageNotes.get(cut.start) ?? "";
        input.addEventListener("input", () => outageNotes.set(cut.start, input.value));
        label.append(text, input);
        return label;
    }));
}

function exportEvents(rows) {
    return rows.map(r => {
        let until = "";
        if (r.class !== "event") {
            if (r.end === null)
                until = _("not known");
            else
                until = r.exact ? stamp(r.end) : cockpit.format(_("between $0 and $1"), stamp(r.lastSeenOff), stamp(r.end));
        }
        return {
            start: stamp(r.start),
            end: until,
            duration: r.class === "event" ? "" : cutDurationText(r),
            min: r.min === null ? "" : volts(r.min),
            class: r.class,
            source: r.source === "both" ? _("measured and UPS events") : r.source === "events" ? _("UPS events") : _("measured"),
            reason: r.reason ?? "",
            note: r.class === "cut" ? outageNotes.get(r.start) ?? "" : "",
        };
    });
}

// Readings and UPS events of the plotted range, in time order.
function exportRecords(from, to) {
    const inRange = t => t >= from && t <= to;
    const rows = [];
    for (let i = 0; i < series.length; i++) {
        if (inRange(series.t[i]))
            rows.push({ t: series.t[i], i });
    }
    const extra = series.events.filter(e => inRange(e.t));
    if (rows.length + extra.length > MAX_EXPORT_RECORDS)
        throw new RangeError("too many records");
    rows.push(...extra.map(e => ({ t: e.t, event: e })));
    rows.sort((a, b) => a.t - b.t);
    const num = n => (Number.isFinite(n) ? n.toFixed(1) : "NA");
    return rows.map(({ t, i, event }) => {
        const source = event ?? { linev: series.v[i], battv: series.battv[i], bcharge: series.bcharge[i], loadpct: series.loadpct[i] };
        return {
            time: stamp(t),
            linev: num(source.linev),
            battv: num(source.battv),
            bcharge: num(source.bcharge),
            loadpct: num(source.loadpct),
            tag: event ? "*** EVENT ***" : series.tag[i],
            reason: event ? event.detail : "",
        };
    });
}

function methodNotes() {
    const known = key => ups.get(key) || _("unknown");
    // the same test as outageThreshold(), so the note states what was used
    const cutBasis = parseFloat(ups.get("LOTRANS")) > 0
        ? _("Power cut: a reading below $0 V, the UPS low transfer voltage, or a power failure reported by the UPS.")
        : _("Power cut: a reading below $0 V (half the nominal voltage, because the UPS low transfer voltage was not available), or a power failure reported by the UPS.");
    return [
        cockpit.format(_("UPS: $0, serial number $1."), known("MODEL"), known("SERIALNO")),
        cockpit.format(_("Limits $0 to $1 V; nominal $2 V."), limits.min.toFixed(1), limits.max.toFixed(1), limits.nominal.toFixed(0)),
        cockpit.format(cutBasis, limits.outage.toFixed(0)),
        _("The line voltage reported by apcupsd can be refreshed much less often than the monitor reads it: about every 10 seconds was measured on a Back-UPS BE1050G2 connected by USB. A dip or surge shorter than the refresh interval can be missed, and the start, end and duration of one are accurate only to about that interval. Short power failures may appear only in the UPS event file."),
        _("The UPS may report whole volts, so a reading within 1 V of a limit may really be on either side of it."),
        _("A UPS is not a calibrated power-quality meter."),
        _("Where a time is given as \"between\", the return of power was not observed: it happened at some time in that window."),
    ];
}

// The report for the plotted range as { name, html }, or null after showing why not.
function buildReport() {
    const view = chart.view;
    if (!view) {
        exportStatus(_("Plot a range first."));
        return null;
    }
    const checked = id => $(id).checked;
    const { from, to, end, rows } = view;
    try {
        const stats = rangeStats(series, from, to, end, limits);
        const html = buildExportHtml({
            title: _("UPS line voltage report"),
            generated: stamp(Date.now()),
            period: stamp(from) + " – " + stamp(to),
            warnings: eventWarnings(),
            chartPng: checked("exp-graph") ? chart.exportPng() : undefined,
            summary: checked("exp-summary") ? summaryItems(stats, rows) : undefined,
            events: checked("exp-events") ? exportEvents(rows) : undefined,
            notes: checked("exp-notes") ? methodNotes() : undefined,
            records: checked("exp-records") ? exportRecords(from, to) : undefined,
            columns: Array.from(document.querySelectorAll("input[name=exp-column]:checked"), c => c.value),
        });
        const start = stamp(from);
        return { name: n => reportName(start, from, to, n), html };
    } catch (ex) {
        exportStatus(ex instanceof RangeError
            ? _("Too many records to export (the limit is 100,000). Choose a shorter range or leave out Records.")
            : cockpit.format(_("Cannot create the report: $0"), ex.message || String(ex)));
        return null;
    }
}

// Feedback beside the buttons, where it can be seen.
function exportStatus(message) {
    $("exp-status").textContent = message;
    $("exp-link").classList.add("ups-hidden");
}

let reportUrl = null; // kept until the next report, so the link stays usable

function download() {
    const report = buildReport();
    if (!report)
        return;
    if (reportUrl)
        URL.revokeObjectURL(reportUrl);
    // a generic type, so the browser saves the file rather than showing it
    reportUrl = URL.createObjectURL(new Blob([report.html], { type: "application/octet-stream" }));
    const link = $("exp-link");
    link.href = reportUrl;
    link.download = report.name(1);
    exportStatus(cockpit.format(_("Created $0. If no download started:"), link.download));
    link.classList.remove("ups-hidden");
    link.click();
}

// Never overwrite: tag "-" means "only if the file does not exist". The report
// holds the UPS serial number, so only its owner can read it.
async function writeNewFile(dir, report) {
    for (let n = 1; ; n++) {
        const path = dir + "/" + report.name(n);
        try {
            await cockpit.file(path, { attrs: { mode: 0o600 } }).replace(report.html, "-");
            return path;
        } catch (ex) {
            if (ex.problem !== "change-conflict" || n >= 100)
                throw ex;
        }
    }
}

// For browsers that will not download from Cockpit: write to the user's home folder.
async function saveOnServer() {
    const report = buildReport();
    if (!report)
        return;
    exportStatus(_("Saving…"));
    try {
        const { home } = await cockpit.user();
        const path = await writeNewFile(home, report);
        exportStatus(cockpit.format(_("Saved on the server as $0"), path));
    } catch (ex) {
        exportStatus(cockpit.format(_("Cannot save the report: $0"), ex.message || String(ex)));
    }
}

$("exp-download").addEventListener("click", download);
$("exp-save").addEventListener("click", saveOnServer);

/* ---------------------------------------------------------------- init */

cockpit.transport.wait(() => {
    window.setInterval(refreshStatus, STATUS_INTERVAL_MS);
    document.addEventListener("visibilitychange", refreshStatus);
    refreshStatus();

    setPreset("today");
    Promise.resolve(cockpit.file(SYSCONFIG).read())
            .then(text => { limits = { ...parseLimits(text), gapMs: gapMs(text) } })
            .catch(() => {}) // unreadable: keep the UK defaults
            .finally(() => load());
});
