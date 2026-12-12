/*
 * Pure functions for apcupsd-linev logs.
 * No DOM and no Cockpit API, so everything here is unit-tested under Node.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Log lines (see linev/apcupsd-linev-monitor):
 *   YYYY-MM-DD HH:MM:SS +ZZZZ <TAB> LINEV <TAB> BATTV <TAB> BCHARGE <TAB> LOADPCT <TAB> TAG
 * and, for UPS events:
 *   ... <TAB> LOADPCT <TAB> *** EVENT *** <TAB> DETAIL
 */

export const TAGS = ["START", "STOP", "END", "CHANGE", "HOLD", "LOW", "HIGH", "NORMAL", "COMMLOST"];
// Defaults: the UK statutory range for a 230 V supply (ESQCR 2002, reg. 27:
// +10 % / -6 %). Other regions set LINEV_MIN/MAX/NOMINAL in the sysconfig file.
export const DEFAULT_LIMITS = Object.freeze({ min: 216.2, max: 253.0, nominal: 230.0, isDefault: true });
export const DAY_MS = 86400000;
// Logs are rotated daily and kept 31 days, so with today's file up to 32 days.
export const MAX_RANGE_MS = 32 * DAY_MS;

const STAMP = "(\\d{4})-(\\d{2})-(\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) ([+-])(\\d{2})(\\d{2})";
const NUM = "(NA|\\d{1,4}(?:\\.\\d+)?)";
const VALUES = "\\t" + NUM + "\\t" + NUM + "\\t" + NUM + "\\t" + NUM;
const LINE_RE = new RegExp("^" + STAMP + VALUES + "\\t(" + TAGS.join("|") + ")$");
const EVENT_RE = new RegExp("^" + STAMP + VALUES + "\\t\\*\\*\\* EVENT \\*\\*\\*\\t([\\x20-\\x7e]{1,200})$");
// A line of apcupsd.events: timestamp, two spaces, message.
const APCUPSD_EVENT_RE = new RegExp("^" + STAMP + "  (\\S.*)$");

// Log file names: today's file, and rotated ones named after the day they cover.
const FILE_RE = /^apcupsd\.linev(?:-(\d{4})(\d{2})(\d{2}))?(\.gz)?$/;

const num = s => (s === "NA" ? NaN : Number(s));
const isGapTag = tag => tag === "COMMLOST" || tag === "STOP";
const DEFAULT_GAP_MS = 10000;

/** {t, offsetMin} from the nine STAMP groups of a match, or null if out of range. */
function parseStamp(m) {
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
    const oh = Number(m[8]);
    const om = Number(m[9]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60 || oh > 14 || om > 59)
        return null;
    const offsetMin = (m[7] === "-" ? -1 : 1) * (oh * 60 + om) || 0; // never -0
    return { t: Date.UTC(y, mo - 1, d, h, mi, s) - offsetMin * 60000, offsetMin };
}

/** Parse one log line. Returns null for anything malformed. */
export function parseLine(line) {
    const data = LINE_RE.exec(line);
    const m = data || EVENT_RE.exec(line);
    const stamp = m && parseStamp(m);
    if (!stamp)
        return null;
    const rec = {
        ...stamp,
        linev: num(m[10]),
        battv: num(m[11]),
        bcharge: num(m[12]),
        loadpct: num(m[13]),
        tag: data ? m[14] : "EVENT",
    };
    if (!data)
        rec.detail = m[14];
    return rec;
}

/**
 * Time-ordered records held as parallel arrays (compact for ~1M points).
 * after[i] is the value from t[i] until the next record: NaN after
 * COMMLOST or STOP, and for unmeasured time, so those show as gaps.
 * UPS events are kept apart in `events`; they never change the plotted level.
 */
export class Series {
    constructor() {
        this.t = [];
        this.v = [];
        this.after = [];
        this.tag = [];
        this.battv = [];
        this.bcharge = [];
        this.loadpct = [];
        this.off = [];
        this.unmeasured = [];
        this.events = [];
        this._eventKeys = new Set();
        this.malformed = 0;
        this.ordered = true;
    }

    get length() { return this.t.length }

    /** Add a parsed line. Returns false if it was malformed or a repeated event. */
    add(rec) {
        if (!rec) {
            this.malformed++;
            return false;
        }
        if (rec.tag === "EVENT")
            return this._addEvent(rec);
        if (this.t.length && rec.t < this.t[this.t.length - 1])
            this.ordered = false;
        this.t.push(rec.t);
        this.v.push(rec.linev);
        this.after.push(isGapTag(rec.tag) ? NaN : rec.linev);
        this.tag.push(rec.tag);
        this.battv.push(rec.battv);
        this.bcharge.push(rec.bcharge);
        this.loadpct.push(rec.loadpct);
        this.off.push(rec.offsetMin);
        this.unmeasured.push(false);
        return true;
    }

    _addEvent({ t, offsetMin, detail, linev, battv, bcharge, loadpct }) {
        const key = t + "|" + detail;
        if (this._eventKeys.has(key))
            return false;
        this._eventKeys.add(key);
        this.events.push({ t, offsetMin, detail, linev, battv, bcharge, loadpct });
        return true;
    }

    /**
     * Mark time that was not measured: the monitor restarted without closing the
     * old level, or stopped writing while outside the limits (where it writes
     * every sample). Recomputed from the records, so it is safe to call again.
     */
    markUnmeasured(limits, end) {
        const gapLimit = limits.gapMs ?? DEFAULT_GAP_MS;
        const n = this.t.length;
        for (let i = 0; i < n; i++) {
            const tag = this.tag[i];
            const v = this.v[i];
            const next = i + 1 < n ? this.t[i + 1] : end;
            const restarted = i + 1 < n && this.tag[i + 1] === "START" && !(tag === "END" || isGapTag(tag));
            const silent = (v < limits.min || v > limits.max) && next - this.t[i] > gapLimit;
            this.unmeasured[i] = restarted || silent;
            this.after[i] = this.unmeasured[i] || isGapTag(tag) ? NaN : v;
        }
    }

    /** Add a block of text; a trailing partial line is returned for later. */
    addText(text) {
        const lines = text.split("\n");
        const rest = lines.pop();
        for (const line of lines) {
            if (line !== "")
                this.add(parseLine(line));
        }
        return rest;
    }

    /** Restore time order if files overlapped or the clock stepped back. */
    sort() {
        this.events.sort((a, b) => a.t - b.t);
        if (this.ordered)
            return;
        const idx = Array.from({ length: this.t.length }, (_, i) => i).sort((a, b) => this.t[a] - this.t[b] || a - b);
        for (const key of ["t", "v", "after", "tag", "battv", "bcharge", "loadpct", "off", "unmeasured"])
            this[key] = idx.map(i => this[key][i]);
        this.ordered = true;
    }

    /** Index of the last record at or before time, or -1. */
    indexAt(time) {
        let lo = 0;
        let hi = this.t.length - 1;
        let ans = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (this.t[mid] <= time) {
                ans = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return ans;
    }

    /**
     * Call fn(start, end, value, index) for each step segment clipped to
     * [from, to]. The last record extends to `end`.
     */
    forEachSegment(from, to, end, fn) {
        const n = this.t.length;
        for (let i = Math.max(0, this.indexAt(from)); i < n; i++) {
            const s = this.t[i];
            if (s > to)
                break;
            const e = i + 1 < n ? this.t[i + 1] : end;
            const a = Math.max(s, from);
            const b = Math.min(e, to);
            if (b >= a)
                fn(a, b, this.after[i], i);
        }
    }
}

/**
 * Feeds `tail -F` output into a Series that was loaded from the log files.
 *
 * The page starts tail *before* reading the files, so nothing written in
 * between is missed; lines that both tail and the file read delivered are
 * dropped here. Chunks may end mid-line; the remainder is kept for the next
 * chunk. Rule: a line older than the newest record is already loaded; a line
 * with the same timestamp is new unless an identical record (time, tag,
 * value) is already there.
 */
export class LiveFeed {
    constructor(series) {
        this.series = series;
        this.partial = "";
        this.added = 0;
        this.skipped = 0;
        this._resetSeen();
    }

    _key(t, tag, v) { return t + "|" + tag + "|" + v }

    _resetSeen() {
        const s = this.series;
        const n = s.length;
        this.newest = n ? s.t[n - 1] : -Infinity;
        this.seen = new Set();
        for (let i = n - 1; i >= 0 && s.t[i] === this.newest; i--)
            this.seen.add(this._key(s.t[i], s.tag[i], s.v[i]));
    }

    push(chunk) {
        const lines = (this.partial + chunk).split("\n");
        this.partial = lines.pop();
        for (const line of lines) {
            if (line === "")
                continue;
            const rec = parseLine(line);
            if (!rec) {
                this.series.malformed++;
                continue;
            }
            if (rec.tag === "EVENT") {
                // may be older than the newest sample: only an exact repeat is dropped
                if (this.series.add(rec))
                    this.added++;
                else
                    this.skipped++;
                continue;
            }
            const key = this._key(rec.t, rec.tag, rec.linev);
            if (rec.t < this.newest || (rec.t === this.newest && this.seen.has(key))) {
                this.skipped++;
                continue;
            }
            if (rec.t > this.newest) {
                this.newest = rec.t;
                this.seen = new Set();
            }
            this.seen.add(key);
            this.series.add(rec);
            this.added++;
        }
    }
}

/**
 * Per-pixel-column summary for drawing: min/max, plus the first and last
 * value in each column (for the vertical step risers). Keeps every spike,
 * however short, while drawing at most `width` columns.
 */
export function envelope(series, from, to, end, width) {
    const lo = new Float64Array(width).fill(NaN);
    const hi = new Float64Array(width).fill(NaN);
    const first = new Float64Array(width).fill(NaN);
    const last = new Float64Array(width).fill(NaN);
    const span = to - from;
    if (span <= 0 || width <= 0)
        return { lo, hi, first, last };

    series.forEachSegment(from, to, end, (a, b, v) => {
        if (!Number.isFinite(v))
            return;
        const c0 = Math.min(width - 1, Math.floor((a - from) / span * width));
        const c1 = b > a ? Math.min(width - 1, Math.max(c0, Math.ceil((b - from) / span * width) - 1)) : c0;
        for (let c = c0; c <= c1; c++) {
            if (Number.isNaN(lo[c])) {
                lo[c] = hi[c] = first[c] = v;
            } else {
                if (v < lo[c]) lo[c] = v;
                if (v > hi[c]) hi[c] = v;
            }
            last[c] = v;
        }
    });
    return { lo, hi, first, last };
}

/**
 * Summary figures for a range. With limits.outage set, readings below it are
 * power cuts: counted on their own, not as minimum or excursions.
 */
export function rangeStats(series, from, to, end, limits = DEFAULT_LIMITS) {
    let min = Infinity;
    let max = -Infinity;
    let outMs = 0;
    let excursions = 0;
    let outageMs = 0;
    let outages = 0;
    let unmeasuredMs = 0;
    let prevOut = false;
    let prevCut = false;
    series.forEachSegment(from, to, end, (a, b, v) => {
        if (!Number.isFinite(v)) {
            unmeasuredMs += b - a;
            prevOut = prevCut = false;
            return;
        }
        if (v < limits.outage) {
            outageMs += b - a;
            if (!prevCut)
                outages++;
            prevCut = true;
            prevOut = false;
            return;
        }
        prevCut = false;
        if (v < min) min = v;
        if (v > max) max = v;
        const out = v < limits.min || v > limits.max;
        if (out) {
            outMs += b - a;
            if (!prevOut)
                excursions++;
        }
        prevOut = out;
    });
    let commLost = 0;
    let records = 0;
    for (let i = Math.max(0, series.indexAt(from - 1) + 1); i < series.length && series.t[i] <= to; i++) {
        records++;
        if (series.tag[i] === "COMMLOST")
            commLost++;
    }
    return {
        min: Number.isFinite(min) ? min : NaN,
        max: Number.isFinite(max) ? max : NaN,
        outMs,
        excursions,
        outages,
        outageMs,
        unmeasuredMs,
        commLost,
        records,
    };
}

/** Longest silence expected while outside the limits: max(10 s, 3 x INTERVAL). */
export function gapMs(sysconfigText) {
    const m = /^\s*INTERVAL=([0-9]{1,4})\s*$/m.exec(sysconfigText || "");
    return Math.max(DEFAULT_GAP_MS, m ? Number(m[1]) * 3000 : 0);
}

/** Voltage below which a reading is a power cut: the UPS's low transfer voltage. */
export function outageThreshold(statusFields, limits) {
    const volts = parseFloat(statusFields.get("LOTRANS"));
    return volts > 0 ? volts : limits.nominal / 2;
}

/**
 * Parse LINEV_MIN / LINEV_MAX / LINEV_NOMINAL from /etc/sysconfig/apcupsd-linev.
 * Falls back to the UK defaults unless min < max. If the nominal is missing
 * or outside the range, 230 V is used when it fits, otherwise the midpoint.
 */
export function parseLimits(text) {
    const get = key => {
        const m = new RegExp("^\\s*" + key + "=([0-9]{1,4}(?:\\.[0-9]+)?)\\s*$", "m").exec(text || "");
        return m ? Number(m[1]) : NaN;
    };
    const min = get("LINEV_MIN");
    const max = get("LINEV_MAX");
    if (!(Number.isFinite(min) && Number.isFinite(max) && min < max))
        return { ...DEFAULT_LIMITS };
    let nominal = get("LINEV_NOMINAL");
    if (!(nominal > min && nominal < max))
        nominal = min <= DEFAULT_LIMITS.nominal && DEFAULT_LIMITS.nominal <= max ? DEFAULT_LIMITS.nominal : (min + max) / 2;
    const isDefault = min === DEFAULT_LIMITS.min && max === DEFAULT_LIMITS.max && nominal === DEFAULT_LIMITS.nominal;
    return { min, max, nominal, isDefault };
}

function localDayNumber(ms) {
    const d = new Date(ms);
    return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

/**
 * Choose which log files to read for [from, to]. File names come from a
 * directory listing and are validated here; only matching names are used.
 * A day either side is included because the server and browser time zones
 * may differ; records are filtered by time afterwards anyway.
 */
export function pickFiles(names, from, to, now) {
    const first = localDayNumber(from) - 1;
    const lastDay = localDayNumber(to) + 1;
    const byDay = new Map();
    let current = null;
    for (const name of names) {
        const m = FILE_RE.exec(name);
        if (!m)
            continue;
        if (!m[1]) {
            if (!m[4])
                current = name; // today's file is never compressed
            continue;
        }
        const day = Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS);
        if (day < first || day > lastDay)
            continue;
        // Prefer the uncompressed copy if both exist mid-compression.
        if (!byDay.has(day) || !m[4])
            byDay.set(day, { name, gz: Boolean(m[4]) });
    }
    const files = [...byDay.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
    if (current && to >= now - 2 * DAY_MS)
        files.push({ name: current, gz: false, current: true });
    return files;
}

// apcupsd's event file, and copies rotated by logrotate.
const EVENT_FILE_RE = /^apcupsd\.events(?:-\d{8})?(\.gz)?$/;

/** The apcupsd event files in a directory listing; names are validated here. */
export function pickEventFiles(names) {
    return names.flatMap(name => {
        const m = EVENT_FILE_RE.exec(name);
        return m ? [{ name, gz: Boolean(m[1]) }] : [];
    });
}

const TICK_STEPS = [
    10e3, 30e3, 60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 15 * 60e3, 30 * 60e3,
    3600e3, 2 * 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, DAY_MS, 2 * DAY_MS, 7 * DAY_MS,
];

/** Time-axis ticks aligned to local time, about `maxTicks` of them. */
export function timeTicks(from, to, maxTicks) {
    const span = to - from;
    if (!(span > 0) || maxTicks < 1)
        return { step: 0, ticks: [] };
    const step = TICK_STEPS.find(s => span / s <= maxTicks) || TICK_STEPS[TICK_STEPS.length - 1];
    const ticks = [];
    if (step >= DAY_MS) {
        const d = new Date(from);
        d.setHours(0, 0, 0, 0);
        while (d.getTime() < from)
            d.setDate(d.getDate() + 1);
        const days = step / DAY_MS;
        for (; d.getTime() <= to; d.setDate(d.getDate() + days))
            ticks.push(d.getTime());
    } else {
        const midnight = new Date(from);
        midnight.setHours(0, 0, 0, 0);
        const base = midnight.getTime();
        for (let t = base + Math.ceil((from - base) / step) * step; t <= to; t += step)
            ticks.push(t);
    }
    return { step, ticks };
}

/** Value-axis range that always shows both limit lines. */
export function valueRange(stats, limits = DEFAULT_LIMITS) {
    const lo = Number.isFinite(stats.min) ? Math.min(stats.min, limits.min) : limits.min;
    const hi = Number.isFinite(stats.max) ? Math.max(stats.max, limits.max) : limits.max;
    return { lo: Math.floor((lo - 4) / 5) * 5, hi: Math.ceil((hi + 4) / 5) * 5 };
}

/** "1 h 5 min", "42 s" */
export function formatDuration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60)
        return s + " s";
    const parts = [];
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d) parts.push(d + " d");
    if (h) parts.push(h + " h");
    if (m && !d) parts.push(m + " min");
    return parts.join(" ") || "0 s";
}

/** Parse `apcaccess status` output into a Map of KEY -> value. */
export function parseStatus(text) {
    const fields = new Map();
    for (const line of (text || "").split("\n")) {
        const m = /^([A-Z0-9 ]{1,9}?)\s*:\s?(.*)$/.exec(line);
        if (m)
            fields.set(m[1].trim(), m[2].trim());
    }
    return fields;
}

/** "YYYY-MM-DD HH:MM:SS +ZZZZ", as in the logs. */
export function formatStamp(ms, offsetMin) {
    const local = new Date(ms + offsetMin * 60000).toISOString();
    const abs = Math.abs(offsetMin);
    const pad = n => String(n).padStart(2, "0");
    return local.slice(0, 10) + " " + local.slice(11, 19) + " " +
        (offsetMin < 0 ? "-" : "+") + pad(Math.floor(abs / 60)) + pad(abs % 60);
}

/* ------------------------------------------------------- range selection */

/** Time at canvas x position `px`, or null outside the plot. */
export function xToTime(px, { left, width, from, to }) {
    if (!(px >= left && px <= left + width))
        return null;
    return Math.round(from + (px - left) / width * (to - from));
}

/** Range chosen by dragging from x0 to x1: at least 10 s, inside the plot. */
export function dragRange(x0, x1, geom) {
    const a = xToTime(x0, geom);
    if (a === null)
        return null;
    const b = xToTime(Math.min(Math.max(x1, geom.left), geom.left + geom.width), geom);
    let from = Math.min(a, b);
    let to = Math.max(a, b);
    if (to - from < DEFAULT_GAP_MS) {
        to = from + DEFAULT_GAP_MS;
        if (to > geom.to) {
            to = geom.to;
            from = to - DEFAULT_GAP_MS;
        }
    }
    return { from, to };
}

/* ------------------------------------------------------------ UPS events */

const EVENT_KINDS = new Map([
    ["Power failure.", "powerfail"],
    ["Running on UPS batteries.", "onbattery"],
    ["Power is back. UPS running on mains.", "return"],
    ["Mains returned. No longer on UPS batteries.", "return"],
]);
const eventKind = message => EVENT_KINDS.get(message) || "other";

// The same cleaning the monitor applies, so both copies of an event compare equal.
const sanitise = text => text.replace(/[^\x20-\x7e]/g, " ").trim()
        .slice(0, 200);

/** Parse apcupsd.events text into [{t, offsetMin, kind, message}]. */
export function parseEvents(text) {
    const events = [];
    for (const line of (text || "").split("\n")) {
        const m = APCUPSD_EVENT_RE.exec(line);
        const stamp = m && parseStamp(m);
        const message = stamp ? sanitise(m[10]) : "";
        if (message)
            events.push({ ...stamp, kind: eventKind(message), message });
    }
    return events;
}

// Events from apcupsd.events and from the data log, without duplicates.
function mergeEvents(series, events) {
    const byKey = new Map();
    for (const e of events)
        byKey.set(e.t + "|" + e.message, e);
    for (const { t, offsetMin, detail } of series.events)
        byKey.set(t + "|" + detail, { t, offsetMin, kind: eventKind(detail), message: detail });
    return [...byKey.values()].sort((a, b) => a.t - b.t);
}

// apcupsd reports cached values, so a normal reading just after a power failure
// is not evidence that power is back.
const APCUPSD_LAG_MS = 10000;

/**
 * Power cuts from the measured readings and the UPS events together. A cut runs
 * from the first evidence that power was off to the first that it was back.
 */
function findCuts(series, events, limits) {
    const evidence = [];
    for (let i = 0; i < series.length; i++) {
        const v = series.v[i];
        const tag = series.tag[i];
        // STOP and END repeat an earlier level: not a fresh reading
        if (Number.isFinite(v) && tag !== "STOP" && tag !== "END")
            evidence.push({ t: series.t[i], off: v < limits.outage, v });
    }
    for (const e of events) {
        if (e.kind !== "other")
            evidence.push({ t: e.t, off: e.kind !== "return", kind: e.kind });
    }
    evidence.sort((a, b) => a.t - b.t || b.off - a.off);

    const cuts = [];
    let cut = null;
    for (const item of evidence) {
        if (item.off) {
            if (!cut)
                cut = { start: item.t, lastSeenOff: item.t, powerfail: null, min: null, sample: false, event: false, end: null };
            cut.lastSeenOff = item.t;
            if (item.kind === "powerfail")
                cut.powerfail = item.t;
            if (item.kind) {
                cut.event = true;
            } else {
                cut.sample = true;
                cut.min = cut.min === null ? item.v : Math.min(cut.min, item.v);
            }
        } else if (cut) {
            const returned = item.kind === "return" && item.t >= cut.lastSeenOff;
            const measured = !item.kind && item.t > cut.lastSeenOff &&
                (cut.powerfail === null || item.t > cut.powerfail + APCUPSD_LAG_MS);
            if (returned || measured) {
                cut.end = item.t;
                cut.event = cut.event || returned;
                cuts.push(cut);
                cut = null;
            }
        }
    }
    if (cut)
        cuts.push(cut);
    return cuts;
}

// Was the line voltage monitored all the way from `a` to `b`?
function monitored(series, a, b, end) {
    if (b <= a)
        return true;
    let i = series.indexAt(a);
    if (i < 0)
        return false;
    for (; i < series.length && series.t[i] < b; i++) {
        const next = i + 1 < series.length ? series.t[i + 1] : end;
        if (next > a && !Number.isFinite(series.after[i]))
            return false;
    }
    return true;
}

// Contiguous low, high and unmeasured runs, clipped to [from, to].
function runRows(series, from, to, end, limits, inCut) {
    const rows = [];
    let open = null;
    const extend = (cls, a, b, v) => {
        if (open && open.class === cls && open.end === a) {
            open.end = b;
        } else {
            open = { class: cls, start: a, end: b, min: null };
            rows.push(open);
        }
        if (v !== null)
            open.min = open.min === null ? v : Math.min(open.min, v);
    };
    const classOf = v => {
        if (v < limits.outage)
            return null; // part of a cut row
        if (v < limits.min)
            return "low";
        return v > limits.max ? "high" : null;
    };
    for (let i = 0; i < series.length; i++) {
        const s = series.t[i];
        const a = Math.max(s, from);
        const b = Math.min(i + 1 < series.length ? series.t[i + 1] : end, to);
        if (series.unmeasured[i]) {
            // the reading itself was seen, even though what followed was not
            const cls = classOf(series.v[i]);
            if (cls && s >= from && s <= to)
                extend(cls, s, s, series.v[i]);
            if (b > a && !inCut(a))
                extend("unmeasured", a, b, null);
        } else if (b > a) {
            const cls = classOf(series.after[i]);
            if (cls)
                extend(cls, a, b, series.after[i]);
        }
    }
    return rows.map(r => ({
        ...r,
        lastSeenOff: null,
        minDurationMs: r.end - r.start,
        maxDurationMs: r.end - r.start,
        exact: true,
        source: "measured",
        reason: null,
    }));
}

/**
 * Rows for the event table, sorted by start. Call series.markUnmeasured()
 * first. When power returned during unmonitored time, a cut has bounds only:
 * at least up to the last reading without power, at most to the first with it.
 */
export function eventTable(series, events, from, to, end, limits) {
    const all = mergeEvents(series, events);
    const cuts = findCuts(series, all, limits);
    const rows = cuts
            .filter(c => c.start <= to && (c.end ?? c.lastSeenOff) >= from)
            .map(c => {
                const exact = c.end !== null && monitored(series, c.lastSeenOff, c.end, end);
                let source = c.event ? "events" : "measured";
                if (c.event && c.sample)
                    source = "both";
                return {
                    class: "cut",
                    start: c.start,
                    end: c.end,
                    lastSeenOff: c.lastSeenOff,
                    minDurationMs: (exact ? c.end : c.lastSeenOff) - c.start,
                    maxDurationMs: c.end === null ? null : c.end - c.start,
                    exact,
                    min: c.min,
                    source,
                    reason: null,
                };
            });

    const within = t => cuts.some(c => t >= c.start && t <= (c.end ?? c.lastSeenOff));
    rows.push(...runRows(series, from, to, end, limits, within));

    // status changes reported by the UPS explain nearby rows
    const status = all.filter(e => e.message.startsWith("UPS status "));
    for (const row of rows) {
        const last = row.end ?? row.lastSeenOff;
        const near = status.find(e => e.t >= row.start - APCUPSD_LAG_MS && e.t <= last + APCUPSD_LAG_MS);
        row.reason = near ? near.message : null;
    }

    for (const e of all) {
        const partOfCut = e.kind !== "other" && (e.kind !== "return" || within(e.t));
        if (partOfCut || e.t < from || e.t > to)
            continue;
        rows.push({
            class: "event", start: e.t, end: null, lastSeenOff: null, minDurationMs: null, maxDurationMs: null,
            exact: true, min: null, source: "events", reason: e.message,
        });
    }
    return rows.sort((a, b) => a.start - b.start);
}

/** Like formatDuration, but to the second: a DNO report must not round. */
export function preciseDuration(ms) {
    const s = Math.round(ms / 1000);
    const parts = [
        [Math.floor(s / 86400), "d"], [Math.floor(s / 3600) % 24, "h"],
        [Math.floor(s / 60) % 60, "min"], [s % 60, "s"],
    ].filter(([n]) => n).map(([n, unit]) => n + " " + unit);
    return parts.join(" ") || "0 s";
}

/** Duration of an eventTable row: exact, a range, or a lower bound. */
export function cutDurationText({ exact, minDurationMs, maxDurationMs }) {
    if (maxDurationMs === null)
        return "at least " + preciseDuration(minDurationMs);
    if (exact)
        return preciseDuration(maxDurationMs);
    return "between " + preciseDuration(minDurationMs) + " and " + preciseDuration(maxDurationMs);
}

/* ------------------------------------------------------- preset ranges */

const PRESETS = new Map([
    ["today", now => new Date(now).setHours(0, 0, 0, 0)],
    ["week", now => now - 7 * DAY_MS],
    ["month", now => now - 30 * DAY_MS],
    // everything kept; a minute inside the limit, so it is never refused
    ["all", now => now - MAX_RANGE_MS + 60000],
]);

/** Start of a named range that ends now, or null for an unknown name. */
export function presetRange(name, now) {
    return PRESETS.get(name)?.(now) ?? null;
}

/* ----------------------------------------------------------- HTML export */

/**
 * "ups-report-YYYYMMDDTHHMMSS-<seconds>s.html": the start as logged and the
 * length, which is shorter than giving both ends. n numbers a later copy.
 */
export function reportName(fromStamp, from, to, n = 1) {
    const start = fromStamp.slice(0, 19).replace(/[-:]/g, "")
            .replace(" ", "T");
    return "ups-report-" + start + "-" + Math.round((to - from) / 1000) + "s" + (n > 1 ? "-" + n : "") + ".html";
}

const MAX_EXPORT_RECORDS = 100000;
const PNG_URI_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const EXPORT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";
const EXPORT_STYLE = "body{font-family:sans-serif;margin:2em;color:#151515;background:#fff}" +
    ".warning{border:2px solid #c9190b;padding:6px}img{max-width:100%}table{border-collapse:collapse;font-size:0.85em}" +
    "th,td{border:1px solid #999;padding:2px 6px;text-align:left}" +
    ".ev-cut{background:#f9d6d6}.ev-low{background:#fde8c4}.ev-high{background:#e5d4f5}" +
    ".ev-unmeasured{background:#e0e0e0}.ev-event{background:#d6e8fa}" +
    "@media print{*{print-color-adjust:exact;-webkit-print-color-adjust:exact}}";
// marker shapes, so the classes do not rely on colour alone
const CLASS_MARKS = new Map([
    ["cut", "\u25a0"], ["low", "\u25bc"], ["high", "\u25b2"], ["unmeasured", "?"], ["event", "\u25c6"],
]);
const COLUMN_TITLES = new Map([
    ["linev", "Line V"], ["battv", "Battery V"], ["bcharge", "Charge %"], ["loadpct", "Load %"],
    ["tag", "Tag"], ["reason", "Detail"],
]);
const HTML_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };

const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => HTML_ENTITIES[c]);

const htmlRow = (cell, values, cls) => "<tr" + (cls ? " class=\"" + cls + "\"" : "") + ">" +
    values.map(v => "<" + cell + ">" + escapeHtml(v) + "</" + cell + ">").join("") + "</tr>\n";

const htmlSection = (name, heading, body) =>
    "<section id=\"section-" + name + "\">\n<h2>" + heading + "</h2>\n" + body + "</section>\n";

const htmlTable = (head, rows) => "<table>\n<thead>" + htmlRow("th", head) + "</thead>\n<tbody>\n" +
    rows.join("") + "</tbody>\n</table>\n";

/**
 * A self-contained report: no script, no external links, every value escaped.
 * Parts that are not given are left out.
 */
export function buildExportHtml({
    title, generated, period, warnings = [], chartPng, summary, events, notes, records, columns = [],
}) {
    if (chartPng !== undefined && !PNG_URI_RE.test(chartPng))
        throw new TypeError("chartPng must be a base64 PNG data URI");
    if (records && records.length > MAX_EXPORT_RECORDS)
        throw new RangeError("too many records to export: " + records.length);

    const parts = [];
    if (chartPng !== undefined)
        parts.push(htmlSection("graph", "Graph", "<img alt=\"Line voltage graph\" src=\"" + chartPng + "\">\n"));
    if (summary)
        parts.push(htmlSection("summary", "Summary", htmlTable(["Figure", "Value"], summary.map(r => htmlRow("td", r)))));
    if (events) {
        const rows = events.map(e => {
            const mark = CLASS_MARKS.get(e.class);
            const cls = mark ? mark + " " + e.class : e.class;
            return htmlRow("td", [e.start, e.end, e.duration, e.min, cls, e.source, e.reason, e.note],
                           mark ? "ev-" + e.class : "");
        });
        parts.push(htmlSection("events", "Events", htmlTable(
            ["Start", "End", "Duration", "Minimum", "Class", "Source", "Detail", "Note"], rows)));
    }
    if (notes) {
        const items = notes.map(n => "<li>" + escapeHtml(n) + "</li>\n").join("");
        parts.push(htmlSection("notes", "Method", "<ul>\n" + items + "</ul>\n"));
    }
    if (records) {
        const chosen = columns.filter(c => COLUMN_TITLES.has(c));
        const rows = records.map(r => htmlRow("td", [r.time, ...chosen.map(c => r[c])]));
        parts.push(htmlSection("records", "Records", htmlTable(["Time", ...chosen.map(c => COLUMN_TITLES.get(c))], rows)));
    }

    return "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n" +
        "<meta http-equiv=\"content-security-policy\" content=\"" + EXPORT_CSP + "\">\n" +
        "<title>" + escapeHtml(title) + "</title>\n<style>" + EXPORT_STYLE + "</style>\n</head>\n<body>\n" +
        "<h1>" + escapeHtml(title) + "</h1>\n<p>Period: " + escapeHtml(period) + "<br>Generated: " +
        escapeHtml(generated) + "</p>\n" +
        warnings.map(w => "<p class=\"warning\"><strong>" + escapeHtml(w) + "</strong></p>\n").join("") +
        parts.join("") + "</body>\n</html>\n";
}
