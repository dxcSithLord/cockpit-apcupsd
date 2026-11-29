/*
 * Pure functions for apcupsd-linev logs.
 * No DOM and no Cockpit API, so everything here is unit-tested under Node.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Log line (see linev/apcupsd-linev-monitor):
 *   YYYY-MM-DD HH:MM:SS +ZZZZ <TAB> LINEV <TAB> BATTV <TAB> BCHARGE <TAB> LOADPCT <TAB> TAG
 */

export const TAGS = ["START", "STOP", "END", "CHANGE", "HOLD", "LOW", "HIGH", "NORMAL", "COMMLOST"];
// Defaults: the UK statutory range for a 230 V supply (ESQCR 2002, reg. 27:
// +10 % / -6 %). Other regions set LINEV_MIN/MAX/NOMINAL in the sysconfig file.
export const DEFAULT_LIMITS = Object.freeze({ min: 216.2, max: 253.0, nominal: 230.0, isDefault: true });
export const DAY_MS = 86400000;

const NUM = "(NA|\\d{1,4}(?:\\.\\d+)?)";
const LINE_RE = new RegExp(
    "^(\\d{4})-(\\d{2})-(\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) ([+-])(\\d{2})(\\d{2})" +
    "\\t" + NUM + "\\t" + NUM + "\\t" + NUM + "\\t" + NUM +
    "\\t(" + TAGS.join("|") + ")$");

// Log file names: today's file, and rotated ones named after the day they cover.
const FILE_RE = /^apcupsd\.linev(?:-(\d{4})(\d{2})(\d{2}))?(\.gz)?$/;

const num = s => (s === "NA" ? NaN : Number(s));

/** Parse one log line. Returns null for anything malformed. */
export function parseLine(line) {
    const m = LINE_RE.exec(line);
    if (!m)
        return null;
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
    const oh = Number(m[8]);
    const om = Number(m[9]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60 || oh > 14 || om > 59)
        return null;
    const offsetMin = (m[7] === "-" ? -1 : 1) * (oh * 60 + om);
    return {
        t: Date.UTC(y, mo - 1, d, h, mi, s) - offsetMin * 60000,
        linev: num(m[10]),
        battv: num(m[11]),
        bcharge: num(m[12]),
        loadpct: num(m[13]),
        tag: m[14],
    };
}

/**
 * Time-ordered records held as parallel arrays (compact for ~1M points).
 * after[i] is the value from t[i] until the next record: NaN after
 * COMMLOST or STOP, so those show as gaps.
 */
export class Series {
    constructor() {
        this.t = [];
        this.v = [];
        this.after = [];
        this.tag = [];
        this.malformed = 0;
        this.ordered = true;
    }

    get length() { return this.t.length }

    add(rec) {
        if (!rec) {
            this.malformed++;
            return;
        }
        const gap = rec.tag === "COMMLOST" || rec.tag === "STOP";
        if (this.t.length && rec.t < this.t[this.t.length - 1])
            this.ordered = false;
        this.t.push(rec.t);
        this.v.push(rec.linev);
        this.after.push(gap ? NaN : rec.linev);
        this.tag.push(rec.tag);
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
        if (this.ordered)
            return;
        const idx = Array.from({ length: this.t.length }, (_, i) => i).sort((a, b) => this.t[a] - this.t[b] || a - b);
        for (const key of ["t", "v", "after", "tag"])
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

/** Summary figures for a range. */
export function rangeStats(series, from, to, end, limits = DEFAULT_LIMITS) {
    let min = Infinity;
    let max = -Infinity;
    let outMs = 0;
    let excursions = 0;
    let prevOut = false;
    series.forEachSegment(from, to, end, (a, b, v) => {
        if (!Number.isFinite(v)) {
            prevOut = false;
            return;
        }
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
        commLost,
        records,
    };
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
