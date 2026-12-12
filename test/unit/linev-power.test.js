// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for UPS event lines, power cuts, unmeasured time, the gap limit,
// range selection and formatting in src/linev-core.js (run with: node --test test/unit/)
//
// Written before the implementation, following the binding "Interface details"
// in docs/requirements-chart-features.md. A missing export fails only the tests
// that use it, because the module is imported as a namespace.

import assert from "node:assert/strict";
import { test } from "node:test";

import * as core from "../../src/linev-core.js";

const T0 = Date.UTC(2026, 10, 28, 0, 0, 0); // 2026-11-28 00:00:00 UTC
const LIMITS = { min: 216.2, max: 253, nominal: 230 };
const OUT = { ...LIMITS, outage: 180 };
const BASE = "2026-11-28 11:50:45 +0000\t230.0\t27.2\t100.0\t8.0";
const EVENT_HEAD = "2026-11-28 11:50:45 +0000\t230.0\t27.2\t100.0\t8.0\t*** EVENT ***";
const DETAIL = "UPS status ONLINE; last transfer: Low line voltage";

const pad = n => String(n).padStart(2, "0");
// Timestamp text for `sec` seconds after T0, in +0000.
const stamp = sec => {
    const d = new Date(T0 + sec * 1000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
        `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
};
const fields = (v, o = {}) => v === "NA"
    ? "NA\tNA\tNA\tNA"
    : `${v}\t${o.battv ?? "27.2"}\t${o.bcharge ?? "100.0"}\t${o.loadpct ?? "8.0"}`;
const line = (sec, v, tag, o) => `${stamp(sec)}\t${fields(v, o)}\t${tag}`;
const eventLine = (sec, v, detail, o) => `${stamp(sec)}\t${fields(v, o)}\t*** EVENT ***\t${detail}`;

function seriesOf(lines) {
    const s = new core.Series();
    s.addText(lines.join("\n") + "\n");
    return s;
}

// ---------- parseLine: offsetMin, data lines and event lines ----------

test("TAGS is unchanged", () => {
    assert.deepEqual(core.TAGS, ["START", "STOP", "END", "CHANGE", "HOLD", "LOW", "HIGH", "NORMAL", "COMMLOST"]);
});

test("parseLine adds offsetMin to every record", () => {
    assert.equal(core.parseLine("2026-11-28 11:50:45 +0000\t230.0\t27.2\t100.0\t8.0\tCHANGE").offsetMin, 0);
    assert.equal(core.parseLine("2026-07-01 13:00:00 +0100\t230.0\t27.2\t100.0\t8.0\tCHANGE").offsetMin, 60);
    assert.equal(core.parseLine("2026-07-01 13:00:00 -0530\t230.0\t27.2\t100.0\t8.0\tCHANGE").offsetMin, -330);
});

test("parseLine reads -0000 as offset 0, not -0", () => {
    assert.equal(core.parseLine("2026-11-28 11:50:45 -0000\t230.0\t27.2\t100.0\t8.0\tCHANGE").offsetMin, 0);
});

test("data lines have no detail key and are unchanged", () => {
    for (const tag of ["LOW", "HIGH", "CHANGE", "HOLD", "START", "NORMAL"]) {
        const r = core.parseLine(`${BASE}\t${tag}`);
        assert.ok(r, tag);
        assert.equal(Object.hasOwn(r, "detail"), false, tag);
        assert.equal(r.tag, tag);
    }
});

test("parseLine rejects a 7-field data line", () => {
    assert.equal(core.parseLine(`${BASE}\tLOW\tsome detail`), null);
});

test("parseLine reads an event line", () => {
    const r = core.parseLine(`${EVENT_HEAD}\t${DETAIL}`);
    assert.deepEqual(r, {
        t: Date.UTC(2026, 10, 28, 11, 50, 45), offsetMin: 0, linev: 230, battv: 27.2, bcharge: 100,
        loadpct: 8, tag: "EVENT", detail: DETAIL,
    });
});

test("parseLine accepts NA values on an event line", () => {
    const r = core.parseLine("2026-11-28 11:50:45 +0000\tNA\tNA\tNA\tNA\t*** EVENT ***\tUPS status ONLINE");
    assert.ok(r);
    assert.ok(Number.isNaN(r.linev));
    assert.equal(r.tag, "EVENT");
});

test("parseLine accepts a detail of 1 to 200 characters in 0x20-0x7E", () => {
    assert.ok(core.parseLine(`${EVENT_HEAD}\tx`));
    assert.ok(core.parseLine(`${EVENT_HEAD}\t${"x".repeat(200)}`));
    assert.equal(core.parseLine(`${EVENT_HEAD}\t${"x".repeat(201)}`), null);
    assert.equal(core.parseLine(`${EVENT_HEAD}\t<b>a ~ b</b>`).detail, "<b>a ~ b</b>");
});

test("parseLine rejects malformed event lines", () => {
    // A valid event line first, so a null below cannot come from a bad base.
    assert.ok(core.parseLine(`${EVENT_HEAD}\t${DETAIL}`));
    for (const bad of [
        `${BASE}\t*** EVENT ***`,                   // 6 fields, no detail
        `${EVENT_HEAD}\t`,                          // empty detail
        `${EVENT_HEAD}\t${"x".repeat(201)}`,        // detail over 200
        `${EVENT_HEAD}\tdetail\tmore`,              // a tab makes 8 fields
        `${EVENT_HEAD}\tcafé`,                 // non-ASCII
        `${EVENT_HEAD}\tbell\u0007`,                // control character
        `${EVENT_HEAD}\tdel\u007f`,                 // DEL is outside 0x20-0x7E
        `${BASE}\tEVENT\tUPS status ONLINE`,        // 6th field must be *** EVENT ***
        `${BASE}\t*** event ***\tx`,                 // wrong case
        `${BASE}\t***EVENT***\tx`,                  // spacing differs
    ])
        assert.equal(core.parseLine(bad), null, JSON.stringify(bad));
});

// ---------- Series: arrays, events and sort() ----------

test("Series keeps battv, bcharge, loadpct, off and unmeasured per record", () => {
    const s = new core.Series();
    s.add(core.parseLine(`${BASE}\tCHANGE`));
    s.add(core.parseLine("2026-11-28 12:00:00 +0100\t0.0\t26.5\t99.0\t3.0\tLOW"));
    assert.deepEqual(s.battv, [27.2, 26.5]);
    assert.deepEqual(s.bcharge, [100, 99]);
    assert.deepEqual(s.loadpct, [8, 3]);
    assert.deepEqual(s.off, [0, 60]);
    // Assumption: unmeasured is false until markUnmeasured has run.
    assert.deepEqual(s.unmeasured, [false, false]);
    assert.deepEqual(s.events, []);
});

test("Series keeps event lines in events, not in the records", () => {
    const s = seriesOf([line(0, "230.0", "START")]);
    s.add(core.parseLine(eventLine(5, "0.0", DETAIL, { battv: "26.0", bcharge: "90.0", loadpct: "12.0" })));
    assert.equal(s.length, 1);
    assert.deepEqual(s.t, [T0]);
    assert.deepEqual(s.v, [230]);
    assert.deepEqual(s.tag, ["START"]);
    assert.deepEqual(s.events, [
        { t: T0 + 5e3, offsetMin: 0, detail: DETAIL, linev: 0, battv: 26, bcharge: 90, loadpct: 12 },
    ]);
});

test("Series events are unique by t and detail", () => {
    const s = new core.Series();
    const ev = core.parseLine(eventLine(5, "230.0", DETAIL));
    s.add(ev);
    s.add(ev);                                                            // same t and detail
    s.add(core.parseLine(eventLine(5, "230.0", "other detail")));         // same t, new detail
    assert.equal(s.events.length, 2);
});

test("Series.sort keeps the record arrays aligned and orders the events", () => {
    const s = seriesOf([
        line(10, "232.0", "CHANGE", { battv: "26.0", bcharge: "90.0", loadpct: "12.0" }),
        line(0, "230.0", "START", { battv: "27.0", bcharge: "100.0", loadpct: "8.0" }),
        eventLine(20, "230.0", "late"),
        eventLine(5, "230.0", "early"),
    ]);
    s.sort();
    assert.deepEqual(s.t, [T0, T0 + 10e3]);
    assert.deepEqual(s.v, [230, 232]);
    assert.deepEqual(s.battv, [27, 26]);
    assert.deepEqual(s.bcharge, [100, 90]);
    assert.deepEqual(s.loadpct, [8, 12]);
    assert.deepEqual(s.off, [0, 0]);
    assert.deepEqual(s.unmeasured, [false, false]);
    assert.deepEqual(s.tag, ["START", "CHANGE"]);
    assert.deepEqual(s.events.map(e => e.detail), ["early", "late"]);
});

test("Series.sort orders events even when the records are already in order", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(10, "232.0", "CHANGE")]);
    s.add(core.parseLine(eventLine(20, "230.0", "late")));
    s.add(core.parseLine(eventLine(5, "230.0", "early")));
    s.sort();
    assert.deepEqual(s.events.map(e => e.t), [T0 + 5e3, T0 + 20e3]);
});

// ---------- LiveFeed with event lines ----------

test("LiveFeed adds an event line to events and not to the records", () => {
    const s = seriesOf([line(0, "230.0", "START")]);
    const feed = new core.LiveFeed(s);
    feed.push(eventLine(5, "230.0", DETAIL) + "\n");
    assert.equal(s.length, 1);
    assert.equal(s.events.length, 1);
    assert.equal(s.events[0].detail, DETAIL);
    assert.equal(feed.added, 1);
    assert.equal(s.malformed, 0);
});

test("LiveFeed adds an event older than the newest sample", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(10, "232.0", "CHANGE")]);
    const feed = new core.LiveFeed(s);
    feed.push(eventLine(5, "230.0", DETAIL) + "\n");
    assert.equal(s.events.length, 1);
    assert.equal(feed.added, 1);
    assert.equal(feed.skipped, 0);
});

test("LiveFeed skips an event whose t and detail are already present", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(10, "232.0", "CHANGE")]);
    s.add(core.parseLine(eventLine(5, "230.0", DETAIL))); // already loaded from the files
    const feed = new core.LiveFeed(s);
    feed.push(eventLine(5, "230.0", DETAIL) + "\n" + eventLine(5, "230.0", "other detail") + "\n");
    assert.equal(s.events.length, 2);
    assert.equal(feed.added, 1);
    assert.equal(feed.skipped, 1);
});

test("LiveFeed joins an event line split across chunks", () => {
    const s = seriesOf([line(0, "230.0", "START")]);
    const feed = new core.LiveFeed(s);
    const text = eventLine(5, "230.0", DETAIL) + "\n";
    feed.push(text.slice(0, 40));
    feed.push(text.slice(40));
    assert.equal(s.events.length, 1);
    assert.equal(s.malformed, 0);
});

test("LiveFeed counts a malformed event line", () => {
    const s = seriesOf([line(0, "230.0", "START")]);
    const feed = new core.LiveFeed(s);
    feed.push(`${stamp(5)}\t${fields("230.0")}\t*** EVENT ***\n`);
    assert.equal(s.malformed, 1);
    assert.equal(s.length, 1);
    assert.equal(s.events.length, 0);
});

// ---------- markUnmeasured (R3.3, interface details) ----------

test("markUnmeasured marks a record that a START follows, unless it is END, STOP or COMMLOST", () => {
    const s = seriesOf([
        line(0, "230.0", "START"),
        line(10, "232.0", "CHANGE"),   // monitor restarted with no END: marked
        line(20, "230.0", "START"),
        line(30, "230.0", "END"),
        line(40, "230.0", "START"),     // after END: not marked
        line(50, "230.0", "STOP"),
        line(60, "230.0", "START"),     // after STOP: not marked
        line(70, "NA", "COMMLOST"),
        line(80, "230.0", "START"),     // after COMMLOST: not marked
    ]);
    s.markUnmeasured(LIMITS, T0 + 90e3);
    assert.deepEqual(s.unmeasured, [false, true, false, false, false, false, false, false, false]);
    assert.ok(Number.isNaN(s.after[1]));
    assert.equal(s.after[0], 230);
});

test("markUnmeasured marks a normal value that a START follows one second later", () => {
    const s = seriesOf([line(0, "230.0", "CHANGE"), line(1, "230.0", "START")]);
    s.markUnmeasured(LIMITS, T0 + 2e3);
    assert.deepEqual(s.unmeasured, [true, false]);
});

test("markUnmeasured: a power cut with no record for more than 10 s is unmeasured", () => {
    // 0.0 LOW every second, then the next record 11 s after the last LOW
    const lows = [1, 2, 3, 4, 5].map(sec => line(sec, "0.0", "LOW"));
    const s = seriesOf([line(0, "230.0", "START"), ...lows, line(16, "230.0", "NORMAL")]);
    s.markUnmeasured(LIMITS, T0 + 100e3);
    assert.deepEqual(s.unmeasured, [false, false, false, false, false, true, false]);
    assert.ok(Number.isNaN(s.after[5]));
    assert.equal(s.after[4], 0);
});

test("markUnmeasured: a gap of exactly 10 s is not unmeasured", () => {
    const lows = [1, 2, 3, 4, 5].map(sec => line(sec, "0.0", "LOW"));
    const s = seriesOf([line(0, "230.0", "START"), ...lows, line(15, "230.0", "NORMAL")]);
    s.markUnmeasured(LIMITS, T0 + 100e3);
    assert.deepEqual(s.unmeasured, [false, false, false, false, false, false, false]);
});

test("markUnmeasured applies a custom gapMs, and a gap of exactly gapMs is not unmeasured", () => {
    const s = seriesOf([
        line(0, "0.0", "LOW"), line(2, "230.0", "NORMAL"),    // 2 s gap
        line(10, "0.0", "LOW"), line(13, "230.0", "NORMAL"),  // 3 s gap
    ]);
    s.markUnmeasured({ ...LIMITS, gapMs: 2000 }, T0 + 20e3);
    assert.deepEqual(s.unmeasured, [false, false, true, false]);
});

test("markUnmeasured takes the gap limit from gapMs(INTERVAL)", () => {
    // INTERVAL=60 gives 180 s: a gap of exactly 180 s is not marked, 181 s is
    const lim = { ...LIMITS, gapMs: core.gapMs("INTERVAL=60\n") };
    const s = seriesOf([
        line(0, "0.0", "LOW"), line(180, "230.0", "NORMAL"),
        line(200, "0.0", "LOW"), line(381, "230.0", "NORMAL"),
    ]);
    s.markUnmeasured(lim, T0 + 400e3);
    assert.deepEqual(s.unmeasured, [false, false, true, false]);
});

test("markUnmeasured: the last record runs to end, and a gap of exactly 10 s is not unmeasured", () => {
    const at10 = seriesOf([line(0, "0.0", "LOW")]);
    at10.markUnmeasured(LIMITS, T0 + 10e3);
    assert.deepEqual(at10.unmeasured, [false]);

    const at11 = seriesOf([line(0, "0.0", "LOW")]);
    at11.markUnmeasured(LIMITS, T0 + 11e3);
    assert.deepEqual(at11.unmeasured, [true]);
});

test("markUnmeasured: values equal to the limits are inside them", () => {
    const lim = { min: 216, max: 253, nominal: 230 };
    const s = seriesOf([
        line(0, "216.0", "NORMAL"),   // equal to min
        line(60, "253.0", "NORMAL"),  // equal to max
        line(120, "215.0", "LOW"),    // below min, long gap: unmeasured
        line(200, "230.0", "NORMAL"),
        line(250, "254.0", "HIGH"),   // above max, long gap: unmeasured
    ]);
    s.markUnmeasured(lim, T0 + 400e3);
    assert.deepEqual(s.unmeasured, [false, false, true, false, true]);
});

test("an event line is not a record, so it does not end a power cut for R3.3", () => {
    // The event at 5 s is not the next record: the gap from the LOW to NORMAL is 60 s
    const s = seriesOf([line(0, "0.0", "LOW"), eventLine(5, "0.0", DETAIL), line(60, "230.0", "NORMAL")]);
    s.markUnmeasured(LIMITS, T0 + 60e3);
    assert.deepEqual(s.unmeasured, [true, false]);
    assert.equal(s.length, 2);
});

test("markUnmeasured does not mark a COMMLOST record by the value rule", () => {
    // Assumption: NA is not "outside" the limits, and COMMLOST is already a gap.
    const s = seriesOf([line(0, "NA", "COMMLOST"), line(60, "230.0", "CHANGE")]);
    s.markUnmeasured(LIMITS, T0 + 120e3);
    assert.deepEqual(s.unmeasured, [false, false]);
});

test("markUnmeasured recomputes from the records, so calling it again is safe", () => {
    const s = seriesOf([line(0, "0.0", "LOW"), line(1, "0.0", "LOW")]);
    s.markUnmeasured(LIMITS, T0 + 30e3);
    assert.deepEqual(s.unmeasured, [false, true]);
    assert.ok(Number.isNaN(s.after[1]));

    s.markUnmeasured(LIMITS, T0 + 30e3);
    assert.deepEqual(s.unmeasured, [false, true]);

    // The next record arrives 1 s later: the mark must clear and the value return.
    s.add(core.parseLine(line(2, "230.0", "NORMAL")));
    s.markUnmeasured(LIMITS, T0 + 30e3);
    assert.deepEqual(s.unmeasured, [false, false, false]);
    assert.equal(s.after[1], 0);
});

// ---------- gapMs(sysconfigText) ----------

test("gapMs is max(10 s, 3 x INTERVAL)", () => {
    assert.equal(core.gapMs("INTERVAL=1\nLINEV_MIN=216.2\n"), 10000);
    assert.equal(core.gapMs("INTERVAL=5\n"), 15000);
    assert.equal(core.gapMs("INTERVAL=60\n"), 180000);
});

test("gapMs is 10 s when INTERVAL is absent or invalid", () => {
    for (const text of [
        null,
        "",
        "LINEV_MIN=207\nLINEV_MAX=253\n",
        "INTERVAL=abc\n",
        "INTERVAL=$(rm -rf /)\n",
        "INTERVAL=1e3\n",
        "INTERVAL=-60\n",
        "INTERVAL=0\n",
        "#INTERVAL=60\n",
    ])
        assert.equal(core.gapMs(text), 10000, JSON.stringify(text));
});

// ---------- rangeStats with limits.outage and unmeasuredMs ----------

test("rangeStats with limits.outage keeps time below it out of min, outMs and excursions", () => {
    const s = seriesOf([
        line(0, "230.0", "START"),
        line(100, "200.0", "LOW"), line(102, "230.0", "NORMAL"),
        line(200, "0.0", "LOW"), line(201, "0.0", "LOW"), line(203, "230.0", "NORMAL"),
        line(300, "NA", "COMMLOST"), line(310, "230.0", "START"),
    ]);
    const st = core.rangeStats(s, T0, T0 + 400e3, T0 + 400e3, OUT);
    assert.equal(st.min, 200);
    assert.equal(st.max, 230);
    assert.equal(st.outMs, 2000);
    assert.equal(st.excursions, 1);
    assert.equal(st.outages, 1);
    assert.equal(st.outageMs, 3000);
    assert.equal(st.unmeasuredMs, 10000);
    assert.equal(st.commLost, 1);
    assert.equal(st.records, 8);
});

test("rangeStats counts each separate cut as an outage", () => {
    const s = seriesOf([
        line(0, "230.0", "START"),
        line(10, "0.0", "LOW"), line(15, "230.0", "NORMAL"),
        line(20, "0.0", "LOW"), line(22, "230.0", "NORMAL"),
    ]);
    const st = core.rangeStats(s, T0, T0 + 30e3, T0 + 30e3, OUT);
    assert.equal(st.outages, 2);
    assert.equal(st.outageMs, 5000 + 2000);
});

test("rangeStats: a value equal to limits.outage is not an outage", () => {
    const s = seriesOf([line(0, "180.0", "LOW"), line(10, "230.0", "NORMAL")]);
    const st = core.rangeStats(s, T0, T0 + 20e3, T0 + 20e3, OUT);
    assert.equal(st.outages, 0);
    assert.equal(st.outageMs, 0);
    assert.equal(st.min, 180);
    assert.equal(st.outMs, 10000);
    assert.equal(st.excursions, 1);
});

test("rangeStats is the same with and without event lines", () => {
    const plain = seriesOf([line(0, "230.0", "START"), line(10, "0.0", "LOW"), line(20, "230.0", "NORMAL")]);
    const withEvents = seriesOf([
        line(0, "230.0", "START"), eventLine(5, "230.0", DETAIL),
        line(10, "0.0", "LOW"), eventLine(15, "0.0", "other"), line(20, "230.0", "NORMAL"),
    ]);
    const a = core.rangeStats(plain, T0, T0 + 30e3, T0 + 30e3, OUT);
    const b = core.rangeStats(withEvents, T0, T0 + 30e3, T0 + 30e3, OUT);
    assert.deepEqual(b, a);
    assert.equal(b.records, 3);
});

test("rangeStats unmeasuredMs counts COMMLOST and STOP gaps, not time before the first record", () => {
    const s = seriesOf([
        line(100, "NA", "COMMLOST"), line(110, "230.0", "START"),
        line(200, "230.0", "STOP"), line(220, "230.0", "START"),
    ]);
    const st = core.rangeStats(s, T0, T0 + 300e3, T0 + 300e3, OUT);
    assert.equal(st.unmeasuredMs, 10000 + 20000);
});

test("rangeStats counts marked unmeasured time after markUnmeasured, and not as outage", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(10, "0.0", "LOW"), line(60, "230.0", "NORMAL")]);
    s.markUnmeasured(OUT, T0 + 120e3);
    const st = core.rangeStats(s, T0, T0 + 120e3, T0 + 120e3, OUT);
    assert.equal(st.unmeasuredMs, 50000);
    assert.equal(st.outageMs, 0);
    assert.equal(st.outages, 0);
});

test("end to end: a cut, then the monitor off and a START two hours later, is unmeasured", () => {
    const s = seriesOf([
        line(0, "230.0", "START"),
        line(1, "0.0", "LOW"), line(2, "0.0", "LOW"), line(3, "0.0", "LOW"),
        line(7203, "230.0", "START"), line(7204, "230.0", "NORMAL"),
    ]);
    s.markUnmeasured(OUT, T0 + 7204e3);
    const st = core.rangeStats(s, T0, T0 + 7204e3, T0 + 7204e3, OUT);
    assert.equal(st.min, 230);
    assert.equal(st.outages, 1);
    assert.equal(st.outageMs, 2000);
    assert.equal(st.unmeasuredMs, 7200e3);
});

test("rangeStats without limits.outage counts a power cut as before", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(100, "0.0", "LOW"), line(102, "230.0", "NORMAL")]);
    const st = core.rangeStats(s, T0, T0 + 200e3, T0 + 200e3, LIMITS);
    assert.equal(st.min, 0);
    assert.equal(st.outMs, 2000);
    assert.equal(st.excursions, 1);
});

// ---------- formatStamp ----------

test("formatStamp writes the logged form with the offset", () => {
    const ms = Date.UTC(2026, 10, 28, 11, 50, 45);
    assert.equal(core.formatStamp(ms, 0), "2026-11-28 11:50:45 +0000");
    assert.equal(core.formatStamp(ms, 60), "2026-11-28 12:50:45 +0100");
    assert.equal(core.formatStamp(ms, -210), "2026-11-28 08:20:45 -0330");
});

test("formatStamp crosses midnight and pads with zeros", () => {
    assert.equal(core.formatStamp(Date.UTC(2026, 0, 1, 0, 30, 0), -60), "2025-12-31 23:30:00 -0100");
    assert.equal(core.formatStamp(Date.UTC(2026, 0, 1, 0, 30, 0), 840), "2026-01-01 14:30:00 +1400");
    assert.equal(core.formatStamp(Date.UTC(2026, 0, 2, 3, 4, 5), 0), "2026-01-02 03:04:05 +0000");
});

test("formatStamp reverses parseLine", () => {
    for (const ts of ["2026-11-28 11:50:45 +0000", "2026-07-01 13:00:00 +0100", "2026-11-28 08:20:45 -0330"]) {
        const r = core.parseLine(`${ts}\t230.0\t27.2\t100.0\t8.0\tCHANGE`);
        assert.equal(core.formatStamp(r.t, r.offsetMin), ts);
    }
});

// ---------- xToTime ----------

test("xToTime maps the plot edges and the middle", () => {
    // 1000 px over 1,000,000 ms, plot starting at x = 100
    const geom = { left: 100, width: 1000, from: T0, to: T0 + 1000000 };
    assert.equal(core.xToTime(100, geom), T0);
    assert.equal(core.xToTime(1100, geom), T0 + 1000000);
    assert.equal(core.xToTime(600, geom), T0 + 500000);
});

test("xToTime returns null outside the plot", () => {
    const geom = { left: 100, width: 1000, from: T0, to: T0 + 1000000 };
    assert.equal(core.xToTime(99, geom), null);
    assert.equal(core.xToTime(1101, geom), null);
    assert.equal(core.xToTime(NaN, geom), null);
});

// ---------- dragRange ----------

// 1000 px over 100 s, so 100 ms per px, plot starting at x = 0
const DRAG = { left: 0, width: 1000, from: T0, to: T0 + 100e3 };

test("dragRange returns the same range for a left-to-right and a right-to-left drag", () => {
    const forward = core.dragRange(500, 700, DRAG);
    assert.deepEqual(forward, { from: T0 + 50e3, to: T0 + 70e3 });
    assert.deepEqual(core.dragRange(700, 500, DRAG), forward);
});

test("dragRange keeps a range of exactly 10 s", () => {
    assert.deepEqual(core.dragRange(500, 600, DRAG), { from: T0 + 50e3, to: T0 + 60e3 });
});

test("dragRange widens a range under 10 s forwards", () => {
    assert.deepEqual(core.dragRange(500, 550, DRAG), { from: T0 + 50e3, to: T0 + 60e3 });
});

test("dragRange widens a click to 10 s", () => {
    assert.deepEqual(core.dragRange(500, 500, DRAG), { from: T0 + 50e3, to: T0 + 60e3 });
});

test("dragRange widens a short drag at the right edge backwards", () => {
    // forwards would pass the plot end at 100 s, so the start moves back
    assert.deepEqual(core.dragRange(990, 1000, DRAG), { from: T0 + 90e3, to: T0 + 100e3 });
});

test("dragRange keeps every result inside the plot and at least 10 s long", () => {
    for (const [x0, x1] of [[0, 1], [998, 999], [995, 999], [500, 501], [0, 1000], [990, 1000], [1000, 1000]]) {
        const r = core.dragRange(x0, x1, DRAG);
        assert.ok(r, `${x0}..${x1}`);
        assert.ok(r.from >= T0 && r.to <= T0 + 100e3, `${x0}..${x1} inside`);
        assert.ok(r.to - r.from >= 10e3, `${x0}..${x1} at least 10 s`);
    }
});

test("dragRange clips an end point outside the plot to the edge", () => {
    assert.deepEqual(core.dragRange(500, 2000, DRAG), { from: T0 + 50e3, to: T0 + 100e3 });
    assert.deepEqual(core.dragRange(500, -50, DRAG), { from: T0, to: T0 + 50e3 });
});

test("dragRange returns null when the drag starts outside the plot", () => {
    assert.equal(core.dragRange(-1, 500, DRAG), null);
    assert.equal(core.dragRange(1001, 500, DRAG), null);
    assert.notEqual(core.dragRange(0, 500, DRAG), null);
});

// ---------- outageThreshold ----------

test("outageThreshold reads LOTRANS from apcaccess status", () => {
    const f = core.parseStatus("LOTRANS  : 180.0 Volts\nLINEV    : 230.0 Volts\n");
    assert.equal(core.outageThreshold(f, LIMITS), 180);
});

test("outageThreshold falls back to half the nominal voltage", () => {
    assert.equal(core.outageThreshold(new Map(), LIMITS), 115);
    assert.equal(core.outageThreshold(new Map(), { min: 114, max: 126, nominal: 120 }), 60);
    // a LOTRANS that is not a number is treated as unavailable
    assert.equal(core.outageThreshold(core.parseStatus("LOTRANS  : NA\n"), LIMITS), 115);
});
