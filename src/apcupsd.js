/*
 * APC UPS page for Cockpit: live status and line-voltage chart.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Security notes:
 *  - Commands run through cockpit.spawn() with fixed argument arrays and no
 *    shell. The only variable arguments are log file names, which must match
 *    a strict pattern (see pickFiles) and are passed after "--".
 *  - All text from the system is written with textContent, never innerHTML.
 *  - Runs as the logged-in user: reading the logs needs the "apclog" group.
 */

import {
    DAY_MS, LiveFeed, Series, envelope, formatDuration, parseLimits, parseStatus,
    pickFiles, rangeStats, timeTicks, valueRange,
} from "./linev-core.js";

const _ = cockpit.gettext;

const APCACCESS = "/usr/sbin/apcaccess";
const LOG_DIR = "/var/log";
const LOG_FILE = LOG_DIR + "/apcupsd.linev";
const SYSCONFIG = "/etc/sysconfig/apcupsd-linev";
const STATUS_INTERVAL_MS = 5000;
const MAX_RANGE_MS = 31 * DAY_MS;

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
    const pad = { left: 52, right: 64, top: 10, bottom: 28 };
    let view = null; // { series, from, to, end, limits }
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

        const { series, from, to, end, limits } = view;
        const plotW = Math.max(1, Math.floor(w - pad.left - pad.right));
        const plotH = Math.max(1, h - pad.top - pad.bottom);
        const stats = rangeStats(series, from, to, end, limits);
        const yr = valueRange(stats, limits);
        const x = t => pad.left + (t - from) / (to - from) * plotW;
        const y = v => pad.top + (yr.hi - v) / (yr.hi - yr.lo) * plotH;
        geom = { x, plotW, from, to };

        const colors = {
            line: css("--ups-line"),
            danger: css("--ups-danger"),
            grid: css("--ups-grid"),
            text: css("--ups-text"),
            subtle: css("--ups-subtle"),
        };
        ctx.font = "12px " + getComputedStyle(document.body).fontFamily;
        ctx.lineWidth = 1;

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

        canvas.setAttribute("aria-label", cockpit.format(_("Line voltage from $0 to $1"),
                                                         new Date(from).toLocaleString(), new Date(to).toLocaleString()));
        showStats(stats, limits);
    }

    function showStats(stats, limits) {
        const v = n => (Number.isFinite(n) ? n.toFixed(1) + " V" : "—");
        setDescriptionList($("linev-stats"), [
            [_("Minimum"), v(stats.min)],
            [_("Maximum"), v(stats.max)],
            [_("Outside limits"), cockpit.format(_("$0 times, $1 in total"), stats.excursions, formatDuration(stats.outMs))],
            [_("Comms lost"), String(stats.commLost)],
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
        if (px < pad.left || px > pad.left + geom.plotW) {
            tip.classList.add("ups-hidden");
            return;
        }
        const t = geom.from + (px - pad.left) / geom.plotW * (geom.to - geom.from);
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
    };
})();

/* ------------------------------------------------------- line voltage */

let limits = parseLimits("");
let series = new Series();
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

function startOfToday() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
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

function render(from, to, isLive) {
    const now = Date.now();
    const end = isLive ? now : Math.min(to, now);
    chart.show({ series, from, to: isLive ? now : to, end, limits });
}

async function load() {
    const id = ++loadId;
    stopLive();
    showError("linev", "");

    const isLive = $("range-live").checked;
    const from = new Date($("range-from").value).getTime();
    const to = isLive ? Date.now() : new Date($("range-to").value).getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
        showError("linev", _("Enter a valid range: From must be before To."));
        return;
    }
    if (to - from > MAX_RANGE_MS) {
        showError("linev", _("The range can be at most 31 days (the logs are kept for 31 days)."));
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
        const listing = await cockpit.spawn(["/usr/bin/find", LOG_DIR, "-maxdepth", "1", "-name", "apcupsd.linev*",
            "-printf", "%f\\n"], { err: "message" });
        const files = pickFiles(listing.split("\n"), from, to, Date.now());
        const texts = [];
        for (const file of files)
            texts.push(await readLog(file));
        if (id !== loadId)
            return; // a newer load started
        const next = new Series();
        for (const text of texts)
            next.addText(text.endsWith("\n") ? text : text + "\n");
        next.sort();
        series = next;
        if (!files.length)
            showError("linev", _("No line-voltage logs found for this range."));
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
            if (!document.hidden && activeTab === "tab-linev") {
                series.sort(); // no-op unless a record arrived out of order
                render(from, Date.now(), true);
            }
        }, 1000);
    }
    render(from, to, isLive);
}

function setToday() {
    $("range-from").value = toLocalInput(startOfToday());
    $("range-to").value = toLocalInput(Date.now());
    $("range-live").checked = true;
    $("range-to").disabled = true;
}

$("range-live").addEventListener("change", ev => {
    $("range-to").disabled = ev.target.checked;
    if (!ev.target.checked && !$("range-to").value)
        $("range-to").value = toLocalInput(Date.now());
});
$("range-form").addEventListener("submit", ev => {
    ev.preventDefault();
    load();
});
$("range-today").addEventListener("click", () => {
    setToday();
    load();
});

/* ---------------------------------------------------------------- init */

cockpit.transport.wait(() => {
    window.setInterval(refreshStatus, STATUS_INTERVAL_MS);
    document.addEventListener("visibilitychange", refreshStatus);
    refreshStatus();

    setToday();
    Promise.resolve(cockpit.file(SYSCONFIG).read())
            .then(text => { limits = parseLimits(text) })
            .catch(() => {}) // unreadable: keep the UK defaults
            .finally(load);
});
