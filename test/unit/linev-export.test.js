// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for parseEvents, eventTable, cutDurationText and buildExportHtml
// in src/linev-core.js (run with: node --test test/unit/)

import assert from "node:assert/strict";
import { test } from "node:test";

import * as core from "../../src/linev-core.js";

const LIMITS = { min: 216.2, max: 253, nominal: 230, outage: 180, gapMs: 10000 };
const BASE = Date.UTC(2026, 11, 4, 12, 0, 0); // 2026-12-04 12:00:00 UTC
const at = s => BASE + s * 1000;
const utc = (d, h, mi, s) => Date.UTC(2026, 11, d, h, mi, s);

const stamp = ms => new Date(ms).toISOString()
        .slice(0, 19)
        .replace("T", " ") + " +0000";
const rec = (ms, linev, tag) => `${stamp(ms)}\t${linev}\t27.2\t100.0\t8.0\t${tag}`;
// Status event line (7 fields); values are NA when the sample was not taken.
const evLine = (ms, detail) => `${stamp(ms)}\tNA\tNA\tNA\tNA\t*** EVENT ***\t${detail}`;

// Records every `step` ms from `from` to `to`, both ends included.
function run(from, to, step, linev, tag) {
    const out = [];
    for (let t = from; t < to; t += step)
        out.push(rec(t, linev, tag));
    out.push(rec(to, linev, tag));
    return out;
}

const evm = (ms, kind, message) => ({ t: ms, offsetMin: 0, kind, message });
const EVENT_TEXT = {
    powerfail: "Power failure.",
    onbattery: "Running on UPS batteries.",
    return: "Power is back. UPS running on mains.",
};
const ev = (ms, kind) => evm(ms, kind, EVENT_TEXT[kind]);

// Builds a Series from log lines, applies R3.3 and returns the event table.
function table(lines, events, from, to) {
    assert.equal(typeof core.eventTable, "function", "eventTable is missing");
    const s = new core.Series();
    s.addText(lines.join("\n") + "\n");
    s.markUnmeasured(LIMITS, to);
    return core.eventTable(s, events, from, to, to, LIMITS);
}

const cutsOf = rows => rows.filter(r => r.class === "cut");

// ---------------------------------------------------------------- parseEvents

test("parseEvents maps power failure, battery and return lines to kinds", () => {
    assert.equal(typeof core.parseEvents, "function", "parseEvents is missing");
    const text = [
        "2026-11-27 15:39:07 +0000  Power failure.",
        "2026-11-27 15:39:13 +0000  Running on UPS batteries.",
        "2026-12-04 15:09:54 +0000  Mains returned. No longer on UPS batteries.",
        "2026-12-04 15:09:54 +0000  Power is back. UPS running on mains.",
    ].join("\n");
    assert.deepEqual(core.parseEvents(text), [
        { t: Date.UTC(2026, 10, 27, 15, 39, 7), offsetMin: 0, kind: "powerfail", message: "Power failure." },
        { t: Date.UTC(2026, 10, 27, 15, 39, 13), offsetMin: 0, kind: "onbattery", message: "Running on UPS batteries." },
        {
            t: Date.UTC(2026, 11, 4, 15, 9, 54), offsetMin: 0, kind: "return",
            message: "Mains returned. No longer on UPS batteries.",
        },
        {
            t: Date.UTC(2026, 11, 4, 15, 9, 54), offsetMin: 0, kind: "return",
            message: "Power is back. UPS running on mains.",
        },
    ]);
});

test("parseEvents keeps apcupsd's own startup, exit and shutdown lines as kind other", () => {
    assert.equal(typeof core.parseEvents, "function", "parseEvents is missing");
    const text = [
        "2026-11-26 23:12:34 +0000  apcupsd 3.14.14 (31 May 2016) redhat startup succeeded",
        "2026-11-26 23:20:37 +0000  apcupsd exiting, signal 15",
        "2026-11-26 23:20:37 +0000  apcupsd shutdown succeeded",
    ].join("\n");
    assert.deepEqual(core.parseEvents(text).map(e => [e.kind, e.message]), [
        ["other", "apcupsd 3.14.14 (31 May 2016) redhat startup succeeded"],
        ["other", "apcupsd exiting, signal 15"],
        ["other", "apcupsd shutdown succeeded"],
    ]);
});

test("parseEvents applies the UTC offset", () => {
    assert.equal(typeof core.parseEvents, "function", "parseEvents is missing");
    assert.deepEqual(core.parseEvents("2026-07-01 13:00:00 +0100  Power failure."), [
        { t: Date.UTC(2026, 6, 1, 12, 0, 0), offsetMin: 60, kind: "powerfail", message: "Power failure." },
    ]);
    assert.deepEqual(core.parseEvents("2026-07-01 13:00:00 -0500  Power failure.")[0].offsetMin, -300);
});

test("parseEvents gives text that is not one of the known messages the kind other", () => {
    assert.equal(typeof core.parseEvents, "function", "parseEvents is missing");
    assert.deepEqual(core.parseEvents("2026-12-04 13:26:45 +0000  Power failure. extra text"), [
        { t: Date.UTC(2026, 11, 4, 13, 26, 45), offsetMin: 0, kind: "other", message: "Power failure. extra text" },
    ]);
});

test("parseEvents rejects lines that are not strictly formed", () => {
    assert.equal(typeof core.parseEvents, "function", "parseEvents is missing");
    for (const bad of [
        "2026-12-04 13:26:45 +0000 Power failure.", // one space
        "2026-12-04 13:26:45 +0000\tPower failure.", // tab
        "2026-13-04 13:26:45 +0000  Power failure.", // month 13
        "2026-12-04 25:26:45 +0000  Power failure.", // hour 25
        "2026-12-04 13:26:45 +9900  Power failure.", // offset out of range
        " 2026-12-04 13:26:45 +0000  Power failure.", // leading space
        "Power failure.", // no timestamp
        "<script>alert(1)</script>",
    ])
        assert.deepEqual(core.parseEvents(bad), [], bad);
});

test("parseEvents returns no events for empty or missing input", () => {
    assert.equal(typeof core.parseEvents, "function", "parseEvents is missing");
    assert.deepEqual(core.parseEvents(""), []);
    assert.deepEqual(core.parseEvents(null), []);
});

// ---------------------------------------------------------------- eventTable

test("eventTable reports a measured cut with its bounds and minimum", () => {
    const rows = table([
        rec(at(0), 230, "START"), rec(at(100), 175, "LOW"), rec(at(101), 230, "NORMAL"), rec(at(200), 230, "STOP"),
    ], [], at(0), at(300));
    assert.deepEqual(rows, [{
        class: "cut", start: at(100), end: at(101), lastSeenOff: at(100), minDurationMs: 1000, maxDurationMs: 1000,
        exact: true, min: 175, source: "measured", reason: null,
    }]);
});

test("eventTable classes readings at the limits as rangeStats does", () => {
    // 179 is below the 180 V transfer voltage (cut). 216 is below LINEV_MIN (low),
    // 216.2 and 253 are inside the limits (no row), 254 is high.
    const rows = table([
        rec(at(0), 230, "START"), rec(at(10), 179, "LOW"), rec(at(13), 216, "LOW"), rec(at(14), 216.2, "NORMAL"),
        rec(at(15), 253, "NORMAL"), rec(at(16), 254, "HIGH"), rec(at(17), 230, "NORMAL"),
    ], [ev(at(12), "return")], at(0), at(30));
    assert.deepEqual(rows.map(r => [r.class, r.start, r.end, r.min]), [
        ["cut", at(10), at(12), 179],
        ["low", at(13), at(14), 216],
        ["high", at(16), at(17), 254],
    ]);
});

test("eventTable gives low rows exact durations equal to their length", () => {
    const rows = table([
        rec(at(0), 230, "START"), rec(at(10), 210, "LOW"), rec(at(11), 205, "LOW"), rec(at(12), 212, "LOW"),
        rec(at(13), 230, "NORMAL"),
    ], [], at(0), at(30));
    assert.deepEqual(rows.map(r => [r.class, r.start, r.end, r.lastSeenOff, r.minDurationMs, r.maxDurationMs,
        r.exact, r.min, r.reason]), [
        ["low", at(10), at(13), null, 3000, 3000, true, 205, null],
    ]);
});

test("eventTable gives an unmeasured row for time after a START, with null min", () => {
    const rows = table([rec(at(0), 230, "CHANGE"), rec(at(50), 230, "START"), rec(at(60), 230, "CHANGE")], [], at(0), at(70));
    assert.deepEqual(rows.map(r => [r.class, r.start, r.end, r.min, r.minDurationMs, r.maxDurationMs, r.exact]), [
        ["unmeasured", at(0), at(50), null, 50000, 50000, true],
    ]);
});

test("eventTable: a cut that overlaps the range is returned whole, not clipped", () => {
    const rows = table([
        rec(at(0), 230, "START"), rec(at(100), 175, "LOW"), rec(at(102), 176, "LOW"), rec(at(104), 230, "NORMAL"),
    ], [ev(at(-100), "powerfail"), ev(at(-50), "return")], at(102), at(300));
    // The cut from -100 to -50 lies wholly before the range and is dropped.
    assert.deepEqual(rows.map(r => [r.class, r.start, r.end, r.minDurationMs, r.maxDurationMs]), [
        ["cut", at(100), at(104), 4000, 4000],
    ]);
});

test("eventTable: 2026-12-04 outage is one cut from the powerfail, with unmeasured time inside it", () => {
    // Real records: 239 V HOLD at 13:26:49, 0 V from 13:26:51 to 13:28:31, then nothing
    // until 239 V NORMAL at 15:09:54 (mains back). Power failure 13:26:45, on battery 13:26:50.
    const lines = [
        rec(utc(4, 13, 26, 49), 239, "HOLD"),
        ...run(utc(4, 13, 26, 51), utc(4, 13, 28, 31), 5000, 0, "LOW"),
        rec(utc(4, 15, 9, 54), 239, "NORMAL"),
    ];
    const events = [
        evm(utc(4, 13, 26, 45), "powerfail", "Power failure."),
        evm(utc(4, 13, 26, 50), "onbattery", "Running on UPS batteries."),
        evm(utc(4, 15, 9, 54), "return", "Mains returned. No longer on UPS batteries."),
        evm(utc(4, 15, 9, 54), "return", "Power is back. UPS running on mains."),
    ];
    const rows = table(lines, events, utc(4, 13, 0, 0), utc(4, 16, 0, 0));
    assert.deepEqual(rows, [{
        class: "cut", start: utc(4, 13, 26, 45), end: utc(4, 15, 9, 54), lastSeenOff: utc(4, 13, 28, 31),
        minDurationMs: 106000, maxDurationMs: 6189000, exact: false, min: 0, source: "both", reason: null,
    }]);
});

test("eventTable: 2026-12-11 outage is one cut from the powerfail to the 17:47:51 START", () => {
    // Real records: 0 V from 09:03:50 to 09:05:03, then the logger is off until the START at 17:47:51.
    // apcupsd's 17:47:49 startup line is also an event; it is not part of the cut.
    const lines = [
        rec(utc(11, 9, 3, 49), 239, "HOLD"),
        ...run(utc(11, 9, 3, 50), utc(11, 9, 5, 3), 5000, 0, "LOW"),
        rec(utc(11, 17, 47, 51), 232, "START"),
    ];
    const events = [
        evm(utc(11, 9, 3, 47), "powerfail", "Power failure."),
        evm(utc(11, 9, 3, 53), "onbattery", "Running on UPS batteries."),
        evm(utc(11, 17, 47, 49), "other", "apcupsd 3.14.14 (31 May 2016) redhat startup succeeded"),
    ];
    const rows = table(lines, events, utc(11, 0, 0, 0), utc(12, 0, 0, 0));
    assert.deepEqual(cutsOf(rows), [{
        class: "cut", start: utc(11, 9, 3, 47), end: utc(11, 17, 47, 51), lastSeenOff: utc(11, 9, 5, 3),
        minDurationMs: 76000, maxDurationMs: 31444000, exact: false, min: 0, source: "both", reason: null,
    }]);
});

test("eventTable: a power failure with no return is a cut with null end and no maximum", () => {
    // Synthetic: 0 V readings after the powerfail, and no return or START afterwards.
    const lines = run(utc(11, 9, 3, 50), utc(11, 9, 5, 3), 5000, 0, "LOW");
    const rows = table(lines, [evm(utc(11, 9, 3, 47), "powerfail", "Power failure.")],
                       utc(11, 0, 0, 0), utc(12, 0, 0, 0));
    const [cut] = cutsOf(rows);
    assert.equal(cut.start, utc(11, 9, 3, 47));
    assert.equal(cut.end, null);
    assert.equal(cut.lastSeenOff, utc(11, 9, 5, 3));
    assert.equal(cut.maxDurationMs, null);
    assert.equal(cut.source, "both");
});

test("eventTable: a reading at mains level within 10 s of the powerfail does not end the cut", () => {
    // 239 V at +4 s is inside the 10 s apcupsd lag after the powerfail, so it is not return evidence.
    const rows = table([
        rec(at(1), 0, "LOW"), rec(at(4), 239, "HOLD"), rec(at(6), 0, "LOW"), rec(at(8), 0, "LOW"),
    ], [ev(at(0), "powerfail")], at(0), at(12));
    const [cut] = cutsOf(rows);
    assert.equal(cut.start, at(0));
    assert.equal(cut.end, null);
    assert.equal(cut.lastSeenOff, at(8));
    assert.equal(cut.maxDurationMs, null);
});

test("eventTable: a cut ended by a return event with no gap is exact", () => {
    // Synthetic: powerfail at 0 s, 0 V at 1 s and 2 s, return at 3 s. No unmeasured time before the return.
    const rows = table([rec(at(1), 0, "LOW"), rec(at(2), 0, "LOW")],
                       [ev(at(0), "powerfail"), ev(at(3), "return")], at(0), at(5));
    assert.deepEqual(rows, [{
        class: "cut", start: at(0), end: at(3), lastSeenOff: at(2), minDurationMs: 3000, maxDurationMs: 3000,
        exact: true, min: 0, source: "both", reason: null,
    }]);
});

test("eventTable: 2026-12-07 sub-second outage with no measured drop is an exact events cut", () => {
    // Real events: powerfail 13:12:58, return 13:12:59. Samples here are synthetic, all above 180 V.
    const rows = table([
        rec(utc(7, 13, 12, 51), 239, "CHANGE"), rec(utc(7, 13, 12, 58), 239, "HOLD"),
        rec(utc(7, 13, 12, 59), 232, "CHANGE"), rec(utc(7, 13, 13, 4), 232, "HOLD"), rec(utc(7, 13, 13, 5), 235, "CHANGE"),
    ], [ev(utc(7, 13, 12, 58), "powerfail"), ev(utc(7, 13, 12, 59), "return")],
                       utc(7, 13, 0, 0), utc(7, 13, 20, 0));
    assert.deepEqual(rows, [{
        class: "cut", start: utc(7, 13, 12, 58), end: utc(7, 13, 12, 59), lastSeenOff: utc(7, 13, 12, 58),
        minDurationMs: 1000, maxDurationMs: 1000, exact: true, min: null, source: "events", reason: null,
    }]);
});

test("eventTable: 2026-11-29 powerfail and return in the same second give a zero-length exact cut", () => {
    // Real events: both at 16:44:56. The samples here are synthetic and above 180 V.
    const rows = table([rec(utc(29, 16, 44, 50), 239, "CHANGE"), rec(utc(29, 16, 45, 10), 239, "CHANGE")],
                       [ev(utc(29, 16, 44, 56), "powerfail"), ev(utc(29, 16, 44, 56), "return")],
                       utc(29, 16, 0, 0), utc(29, 17, 0, 0));
    assert.deepEqual(rows, [{
        class: "cut", start: utc(29, 16, 44, 56), end: utc(29, 16, 44, 56), lastSeenOff: utc(29, 16, 44, 56),
        minDurationMs: 0, maxDurationMs: 0, exact: true, min: null, source: "events", reason: null,
    }]);
});

test("eventTable: a powerfail with a measured cut is one row starting at the powerfail", () => {
    const rows = table([
        rec(at(0), 230, "START"), rec(at(3), 175, "LOW"), rec(at(4), 230, "NORMAL"), rec(at(30), 230, "STOP"),
    ], [ev(at(2), "powerfail"), ev(at(5), "return")], at(0), at(30));
    assert.deepEqual(rows, [{
        class: "cut", start: at(2), end: at(5), lastSeenOff: at(3), minDurationMs: 3000, maxDurationMs: 3000,
        exact: true, min: 175, source: "both", reason: null,
    }]);
});

test("eventTable: a battery line starts a cut, and a repeated return line does not add a second cut", () => {
    const rows = table([rec(at(-10), 230, "CHANGE"), rec(at(-5), 230, "CHANGE")],
                       [ev(at(0), "powerfail"), ev(at(1), "onbattery"), ev(at(300), "return"), ev(at(300), "return")],
                       at(-20), at(400));
    assert.deepEqual(cutsOf(rows).map(r => [r.start, r.end, r.source]), [[at(0), at(300), "events"]]);
});

test("eventTable: a battery line with no power failure before it starts a cut with null end", () => {
    const rows = table([rec(at(0), 230, "START"), rec(at(30), 230, "STOP")], [ev(at(10), "onbattery")], at(0), at(40));
    const [cut] = cutsOf(rows);
    assert.equal(cut.start, at(10));
    assert.equal(cut.end, null);
    assert.equal(cut.source, "events");
});

test("eventTable: a status event within 10 s of a cut gives the cut its reason", () => {
    const rows = table([
        rec(at(0), 230, "START"), rec(at(10), 175, "LOW"), rec(at(11), 230, "NORMAL"),
        evLine(at(15), "UPS status ONBATT; last transfer: Low line voltage"), rec(at(30), 230, "STOP"),
    ], [], at(0), at(40));
    assert.equal(cutsOf(rows)[0].reason, "UPS status ONBATT; last transfer: Low line voltage");
});

test("eventTable: a status event more than 10 s from a cut gives no reason", () => {
    const rows = table([
        rec(at(0), 230, "START"), rec(at(10), 175, "LOW"), rec(at(11), 230, "NORMAL"),
        evLine(at(60), "UPS status ONLINE; last transfer: Forced by software"), rec(at(90), 230, "STOP"),
    ], [], at(0), at(100));
    assert.equal(cutsOf(rows)[0].reason, null);
});

test("eventTable: an other event is an event row with the message as reason and no durations", () => {
    const rows = table([rec(at(0), 230, "START"), rec(at(90), 230, "STOP")],
                       [evm(at(40), "other", "Self test done"), evm(at(-500), "other", "Before the range")], at(0), at(100));
    const events = rows.filter(r => r.class === "event");
    assert.equal(events.length, 1);
    assert.equal(events[0].start, at(40));
    assert.equal(events[0].end, null);
    assert.equal(events[0].min, null);
    assert.equal(events[0].minDurationMs, null);
    assert.equal(events[0].maxDurationMs, null);
    assert.equal(events[0].reason, "Self test done");
});

test("eventTable: an event given both as a parsed line and as a status record is one row", () => {
    const detail = "UPS status ONLINE; last transfer: Forced by software";
    const rows = table([rec(at(0), 230, "START"), evLine(at(15), detail), rec(at(30), 230, "STOP")],
                       [evm(at(15), "other", detail)], at(0), at(40));
    assert.equal(rows.filter(r => r.class === "event").length, 1);
});

test("eventTable sorts rows by start, mixing measured and events cuts", () => {
    const rows = table([
        rec(at(0), 230, "START"), rec(at(10), 175, "LOW"), rec(at(11), 230, "NORMAL"), rec(at(120), 230, "STOP"),
    ], [ev(at(100), "powerfail"), ev(at(101), "return")], at(0), at(200));
    assert.deepEqual(cutsOf(rows).map(r => [r.start, r.source]), [[at(10), "measured"], [at(100), "events"]]);
});

test("eventTable: the 2026-12-04 to 2026-12-11 DNO window includes both cuts whole, touching at its edges", () => {
    const lines = [
        rec(utc(4, 13, 26, 49), 239, "HOLD"),
        ...run(utc(4, 13, 26, 51), utc(4, 13, 28, 31), 5000, 0, "LOW"),
        rec(utc(4, 15, 9, 54), 239, "NORMAL"),
        rec(utc(11, 9, 3, 49), 239, "HOLD"),
        ...run(utc(11, 9, 3, 50), utc(11, 9, 5, 3), 5000, 0, "LOW"),
        rec(utc(11, 17, 47, 51), 232, "START"),
    ];
    const events = [
        evm(utc(4, 13, 26, 45), "powerfail", "Power failure."),
        evm(utc(4, 13, 26, 50), "onbattery", "Running on UPS batteries."),
        evm(utc(4, 15, 9, 54), "return", "Mains returned. No longer on UPS batteries."),
        evm(utc(4, 15, 9, 54), "return", "Power is back. UPS running on mains."),
        evm(utc(11, 9, 3, 47), "powerfail", "Power failure."),
        evm(utc(11, 9, 3, 53), "onbattery", "Running on UPS batteries."),
    ];
    const rows = table(lines, events, utc(4, 15, 9, 54), utc(11, 9, 3, 47));
    assert.deepEqual(cutsOf(rows).map(r => [r.start, r.end, r.lastSeenOff, r.minDurationMs, r.maxDurationMs]), [
        [utc(4, 13, 26, 45), utc(4, 15, 9, 54), utc(4, 13, 28, 31), 106000, 6189000],
        [utc(11, 9, 3, 47), utc(11, 17, 47, 51), utc(11, 9, 5, 3), 76000, 31444000],
    ]);
});

test("eventTable returns no rows for an empty series and no events", () => {
    assert.deepEqual(table([], [], at(0), at(10)), []);
});

// ------------------------------------------------------------ cutDurationText

test("cutDurationText gives the duration of an exact cut", () => {
    assert.equal(typeof core.cutDurationText, "function", "cutDurationText is missing");
    assert.equal(core.cutDurationText({ exact: true, minDurationMs: 1000, maxDurationMs: 1000 }), "1 s");
});

test("cutDurationText gives a range for a bounded cut", () => {
    assert.equal(typeof core.cutDurationText, "function", "cutDurationText is missing");
    assert.equal(core.cutDurationText({ exact: false, minDurationMs: 106000, maxDurationMs: 6189000 }),
                 "between 1 min 46 s and 1 h 43 min 9 s");
});

test("cutDurationText gives a lower bound when the cut has no end", () => {
    assert.equal(typeof core.cutDurationText, "function", "cutDurationText is missing");
    assert.equal(core.cutDurationText({ exact: false, minDurationMs: 76000, maxDurationMs: null }), "at least 1 min 16 s");
});

// --------------------------------------------------------- buildExportHtml

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const PAY = "<img src=x onerror=alert(1)>&\"'";
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";

const FULL = {
    title: "UPS power report",
    generated: "2026-12-12 10:00 +0000",
    period: "2026-12-04 15:09:54 +0000 to 2026-12-11 09:03:47 +0000",
    chartPng: PNG,
    summary: [["Outside limits", "2 excursions"], ["Minimum", "175 V"]],
    events: [{
        start: "2026-12-04 13:26:45 +0000", end: "2026-12-04 15:09:54 +0000", duration: "1 h 43 min",
        min: "0 V", class: "cut", source: "both", reason: "", note: "planned: DNO logger fitted",
    }],
    notes: ["UPS model: Back-UPS XS 1000M"],
    records: [{
        time: "2026-12-04 15:09:54 +0000", linev: "230", battv: "27.2", bcharge: "100", loadpct: "8",
        tag: "NORMAL", reason: "",
    }],
    columns: ["linev", "battv", "bcharge", "loadpct", "tag", "reason"],
};

const exportInput = over => ({ ...FULL, ...over });

// Guard first, so a missing export fails with a clear message rather than passing
// a TypeError-expecting assertion by accident.
function build(input) {
    assert.equal(typeof core.buildExportHtml, "function", "buildExportHtml is missing");
    return core.buildExportHtml(input);
}

// The text of one <section id="section-NAME"> block, or "" if it is absent.
function section(html, name) {
    const start = html.indexOf(`id="section-${name}"`);
    if (start < 0)
        return "";
    const next = html.indexOf("id=\"section-", start + 1);
    return html.slice(start, next < 0 ? html.length : next);
}

const SECTIONS = ["graph", "summary", "events", "notes", "records"];

test("buildExportHtml returns an HTML document with the title in <title>", () => {
    const html = build(exportInput());
    assert.equal(typeof html, "string");
    assert.match(html, /^<!DOCTYPE html>/i);
    assert.match(html, /<title>UPS power report<\/title>/);
});

test("buildExportHtml has exactly one CSP meta tag with the specified policy", () => {
    const html = build(exportInput());
    const metas = (html.match(/<meta\b[^>]*>/gi) || []).filter(m => /content-security-policy/i.test(m));
    assert.equal(metas.length, 1);
    assert.match(metas[0], /http-equiv="content-security-policy"/i);
    assert.equal(/\bcontent="([^"]*)"/.exec(metas[0])[1], CSP);
});

test("buildExportHtml has no script, external resource or event handler", () => {
    const html = build(exportInput());
    for (const re of [/<script\b/i, /<(link|iframe|object|embed|base|form)\b/i, /javascript:/i, /https?:\/\//i, /\son[a-z]+\s*=/i])
        assert.doesNotMatch(html, re);
    for (const m of html.matchAll(/\b(src|href)="([^"]*)"/gi))
        assert.ok(m[2].startsWith("data:image/png;base64,") || m[2].startsWith("#"), m[0]);
});

test("buildExportHtml embeds the chart as a PNG data URI in the graph section", () => {
    const html = build(exportInput());
    assert.ok(section(html, "graph").includes(`src="${PNG}"`));
});

test("buildExportHtml accepts base64 PNG data with +, / and = characters", () => {
    const png = "data:image/png;base64,iVBORw0KGgo/+ab=";
    const html = build(exportInput({ chartPng: png }));
    assert.ok(html.includes(`src="${png}"`));
});

test("buildExportHtml shows all five sections when every part is given", () => {
    const html = build(exportInput());
    for (const name of SECTIONS)
        assert.ok(html.includes(`id="section-${name}"`), name);
});

test("buildExportHtml omits sections for parts that are not given", () => {
    const html = build({ title: "t", generated: "g", period: "p" });
    for (const name of SECTIONS)
        assert.ok(!html.includes(`id="section-${name}"`), name);
});

test("buildExportHtml omits only the records section when records are not given", () => {
    const rest = { ...FULL };
    delete rest.records;
    const html = build(rest);
    assert.ok(!html.includes('id="section-records"'));
    assert.ok(html.includes('id="section-graph"'));
    assert.ok(html.includes('id="section-events"'));
});

test("buildExportHtml shows only the chosen record columns, and always the time", () => {
    const records = [{
        time: "2026-12-04 15:09:54 +0000", linev: "231", battv: "B-VAL", bcharge: "C-VAL", loadpct: "L-VAL",
        tag: "T-VAL", reason: "R-VAL",
    }];
    const html = build(exportInput({ records, columns: ["linev", "tag"] }));
    const rec = section(html, "records");
    assert.ok(rec.includes("231"));
    assert.ok(rec.includes("T-VAL"));
    assert.ok(rec.includes("2026-12-04 15:09:54 +0000"));
    for (const hidden of ["B-VAL", "C-VAL", "L-VAL", "R-VAL"])
        assert.ok(!rec.includes(hidden), hidden);
});

test("buildExportHtml shows record times even with no columns chosen", () => {
    const html = build(exportInput({ columns: [] }));
    assert.ok(section(html, "records").includes("2026-12-04 15:09:54 +0000"));
});

test("buildExportHtml does not render a column name that is not in the list", () => {
    const html = build(exportInput({ columns: ["linev", "\"><script>x</script>"] }));
    assert.doesNotMatch(html, /<script\b/i);
});

test("buildExportHtml shows summary labels and values in the summary section", () => {
    const sum = section(build(exportInput()), "summary");
    assert.ok(sum.includes("Outside limits"));
    assert.ok(sum.includes("2 excursions"));
    assert.ok(sum.includes("175 V"));
});

test("buildExportHtml shows an event's note in the events section", () => {
    const html = build(exportInput());
    assert.ok(section(html, "events").includes("planned: DNO logger fitted"));
});

test("buildExportHtml shows the method notes in the notes section", () => {
    const html = build(exportInput({ notes: ["1 s polling, changes only", "Not a calibrated meter"] }));
    const notes = section(html, "notes");
    assert.ok(notes.includes("1 s polling, changes only"));
    assert.ok(notes.includes("Not a calibrated meter"));
});

test("buildExportHtml escapes ampersands and quotes in the title", () => {
    const html = build(exportInput({ title: "Tom & \"Jerry\"" }));
    assert.ok(html.includes("Tom &amp; "));
    assert.ok(!html.includes("Tom & \"Jerry\""));
});

test("buildExportHtml escapes every inserted string, including notes and reasons", () => {
    const e0 = FULL.events[0];
    const r0 = FULL.records[0];
    const cases = {
        title: { title: PAY },
        generated: { generated: PAY },
        period: { period: PAY },
        "summary label": { summary: [[PAY, "x"]] },
        "summary value": { summary: [["x", PAY]] },
        "method note": { notes: [PAY] },
    };
    for (const k of Object.keys(e0))
        cases["event " + k] = { events: [{ ...e0, [k]: PAY }] };
    for (const k of Object.keys(r0))
        cases["record " + k] = { records: [{ ...r0, [k]: PAY }] };
    for (const [name, over] of Object.entries(cases)) {
        const html = build(exportInput(over));
        assert.ok(!html.includes("<img src=x"), name + ": raw markup present");
        assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"), name + ": not escaped");
        for (const tag of html.match(/<[^>]*>/g) || [])
            assert.doesNotMatch(tag, /\son[a-z]+\s*=/i, name + ": event handler in " + tag);
    }
});

test("buildExportHtml gives each known event class its row class and marker", () => {
    for (const [cls, mark] of [["cut", "■"], ["low", "▼"], ["high", "▲"], ["unmeasured", "?"], ["event", "◆"]]) {
        const html = build(exportInput({ events: [{ ...FULL.events[0], class: cls }] }));
        const row = new RegExp(`<tr class="ev-${cls}">[\\s\\S]*?</tr>`).exec(section(html, "events"));
        assert.ok(row, cls + ": no <tr class=\"ev-" + cls + "\">");
        assert.ok(row[0].includes(mark), cls + ": marker " + mark + " missing");
        assert.ok(row[0].indexOf(mark) < row[0].lastIndexOf(cls), cls + ": marker not before the class name");
    }
});

test("buildExportHtml gives no ev- row class to other event classes", () => {
    const html = build(exportInput({ events: [{ ...FULL.events[0], class: "other" }] }));
    assert.ok(!section(html, "events").includes('class="ev-'));
});

test("buildExportHtml does not let an event class inject an attribute", () => {
    const html = build(exportInput({ events: [{ ...FULL.events[0], class: "cut\" onmouseover=\"x" }] }));
    // escaped text in a cell is harmless; no tag may gain the attribute
    for (const tag of html.match(/<[^>]*>/g) || [])
        assert.doesNotMatch(tag, /onmouseover/i);
    assert.ok(!html.includes('class="ev-'));
});

test("buildExportHtml rejects a chartPng that is not a PNG data URI", () => {
    for (const bad of [
        "data:image/jpeg;base64,/9j/4AAQ",
        "data:image/svg+xml;base64,PHN2Zz4=",
        "data:image/gif;base64,R0lGOD",
        "data:image/png,rawbytes",
        "iVBORw0KGgo=",
        "",
    ])
        assert.throws(() => build(exportInput({ chartPng: bad })), TypeError, bad);
});

test("buildExportHtml rejects javascript: and external URIs in chartPng", () => {
    for (const bad of [
        "javascript:alert(1)",
        "https://example.com/chart.png",
        "http://example.com/chart.png",
        "//example.com/chart.png",
        "data:text/html;base64,PHNjcmlwdD4=",
    ])
        assert.throws(() => build(exportInput({ chartPng: bad })), TypeError, bad);
});

test("buildExportHtml rejects attribute break-out in chartPng", () => {
    for (const bad of [
        "data:image/png;base64,AAAA\" onerror=\"alert(1)",
        "data:image/png;base64,AAAA\"><script>alert(1)</script>",
        "data:image/png;base64,AA AA",
        "data:image/png;base64,AAAA\n",
        "data:image/png;base64,AAAA<b>",
        " data:image/png;base64,AAAA",
    ])
        assert.throws(() => build(exportInput({ chartPng: bad })), TypeError, JSON.stringify(bad));
});

test("buildExportHtml allows exactly 100,000 records", () => {
    const records = new Array(100000).fill(FULL.records[0]);
    const html = build(exportInput({ records }));
    assert.equal(typeof html, "string");
    assert.ok(html.includes('id="section-records"'));
});

test("buildExportHtml refuses more than 100,000 records with a RangeError", () => {
    const records = new Array(100001).fill(FULL.records[0]);
    assert.throws(() => build(exportInput({ records })), RangeError);
});

test("buildExportHtml shows warnings, escaped, whatever sections are chosen", () => {
    const html = core.buildExportHtml({ title: "t", generated: "g", period: "p", warnings: ["<b>missing</b>"] });
    assert.ok(html.includes("<p class=\"warning\"><strong>&lt;b&gt;missing&lt;/b&gt;</strong></p>"));
    const clean = core.buildExportHtml({ title: "t", generated: "g", period: "p" });
    assert.ok(!clean.includes("class=\"warning\""));
});
