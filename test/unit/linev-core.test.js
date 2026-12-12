// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for src/linev-core.js (run with: node --test test/unit/)

import assert from "node:assert/strict";
import { test } from "node:test";

import {
    DAY_MS, LiveFeed, Series, envelope, formatDuration, parseLimits, parseLine, parseStatus,
    pickEventFiles, pickFiles, rangeStats, timeTicks, valueRange,
} from "../../src/linev-core.js";

const T0 = Date.UTC(2026, 10, 28, 0, 0, 0); // 2026-11-28 00:00:00 UTC
const line = (sec, v, tag, off = "+0000") => {
    const d = new Date(T0 + sec * 1000);
    const p = n => String(n).padStart(2, "0");
    const ts = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
        `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${off}`;
    const f = v === "NA" ? "NA\tNA\tNA\tNA" : `${v}\t27.2\t100.0\t8.0`;
    return `${ts}\t${f}\t${tag}`;
};

function seriesOf(lines) {
    const s = new Series();
    s.addText(lines.join("\n") + "\n");
    return s;
}

test("parseLine reads a valid record", () => {
    const r = parseLine("2026-11-28 11:50:45 +0000\t215.0\t27.2\t100.0\t4.0\tLOW");
    assert.deepEqual(r, {
        t: Date.UTC(2026, 10, 28, 11, 50, 45), linev: 215, battv: 27.2, bcharge: 100, loadpct: 4, tag: "LOW",
        offsetMin: 0,
    });
});

test("parseLine applies the UTC offset", () => {
    const bst = parseLine("2026-07-01 13:00:00 +0100\t230.0\t27.2\t100.0\t8.0\tCHANGE");
    assert.equal(bst.t, Date.UTC(2026, 6, 1, 12, 0, 0));
});

test("parseLine accepts NA fields", () => {
    const r = parseLine("2026-11-28 11:50:45 +0000\tNA\tNA\tNA\tNA\tCOMMLOST");
    assert.ok(Number.isNaN(r.linev));
    assert.equal(r.tag, "COMMLOST");
});

test("parseLine rejects malformed input", () => {
    for (const bad of [
        "",
        "2026-11-28 11:50:45 +0000  215.0 27.2 100.0 4.0 LOW", // spaces not tabs
        "2026-11-28 11:50:45 +0000\t215.0\t27.2\t100.0\t4.0\tBOGUS",
        "2026-13-28 11:50:45 +0000\t215.0\t27.2\t100.0\t4.0\tLOW",
        "2026-11-28 25:50:45 +0000\t215.0\t27.2\t100.0\t4.0\tLOW",
        "2026-11-28 11:50:45 +0000\t-215.0\t27.2\t100.0\t4.0\tLOW",
        "2026-11-28 11:50:45 +0000\t215.0\t27.2\t100.0\t4.0\tLOW\textra",
        "<script>alert(1)</script>",
    ])
        assert.equal(parseLine(bad), null, bad);
});

test("Series counts malformed lines and keeps partial lines", () => {
    const s = new Series();
    const rest = s.addText(line(0, "230.0", "START") + "\ngarbage\n" + line(5, "232.0", "CHANGE").slice(0, 10));
    assert.equal(s.length, 1);
    assert.equal(s.malformed, 1);
    assert.equal(rest.length, 10);
});

test("Series.sort restores time order", () => {
    const s = seriesOf([line(10, "232.0", "CHANGE"), line(0, "230.0", "START")]);
    s.sort();
    assert.deepEqual(s.v, [230, 232]);
});

test("gaps after COMMLOST and STOP", () => {
    const s = seriesOf([
        line(0, "230.0", "START"), line(10, "NA", "COMMLOST"),
        line(20, "232.0", "START"), line(30, "232.0", "STOP"),
    ]);
    assert.ok(Number.isNaN(s.after[1]));
    assert.ok(Number.isNaN(s.after[3]));
    assert.equal(s.after[2], 232);
});

test("indexAt finds the record in force", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(10, "232.0", "CHANGE")]);
    assert.equal(s.indexAt(T0 - 1), -1);
    assert.equal(s.indexAt(T0 + 9999), 0);
    assert.equal(s.indexAt(T0 + 10000), 1);
});

test("envelope keeps a one-second spike in a wide column", () => {
    const s = seriesOf([
        line(0, "230.0", "START"), line(1800, "215.0", "LOW"),
        line(1801, "230.0", "NORMAL"), line(3600, "230.0", "STOP"),
    ]);
    const env = envelope(s, T0, T0 + 3600e3, T0 + 3600e3, 10); // 6 minutes per column
    assert.equal(env.lo[5], 215);
    assert.equal(env.hi[5], 230);
    assert.equal(env.lo[0], 230);
    assert.equal(env.hi[9], 230);
});

test("envelope leaves gaps empty", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(1800, "NA", "COMMLOST"), line(3599, "230.0", "START")]);
    const env = envelope(s, T0, T0 + 3600e3, T0 + 3600e3, 4);
    assert.equal(env.lo[0], 230);
    assert.ok(Number.isNaN(env.lo[2]));
});

test("rangeStats counts excursions and time outside limits", () => {
    const s = seriesOf([
        line(0, "230.0", "START"),
        line(100, "215.0", "LOW"), line(101, "214.0", "LOW"), line(102, "219.0", "NORMAL"),
        line(200, "254.0", "HIGH"), line(205, "250.0", "NORMAL"),
        line(300, "NA", "COMMLOST"), line(310, "230.0", "START"),
    ]);
    const st = rangeStats(s, T0, T0 + 400e3, T0 + 400e3);
    assert.equal(st.min, 214);
    assert.equal(st.max, 254);
    assert.equal(st.excursions, 2);
    assert.equal(st.outMs, 2000 + 5000);
    assert.equal(st.commLost, 1);
    assert.equal(st.records, 8);
});

test("rangeStats clips to the range", () => {
    const s = seriesOf([line(0, "215.0", "LOW"), line(100, "230.0", "NORMAL")]);
    const st = rangeStats(s, T0 + 50e3, T0 + 200e3, T0 + 200e3);
    assert.equal(st.outMs, 50000);
    assert.equal(st.records, 1);
});

test("parseLimits reads sysconfig and falls back to the UK default", () => {
    const uk = { min: 216.2, max: 253, nominal: 230, isDefault: true };
    assert.deepEqual(parseLimits("INTERVAL=1\nLINEV_MIN=216.2\nLINEV_MAX=253.0\n"), uk);
    assert.deepEqual(parseLimits("LINEV_MIN=300\nLINEV_MAX=200\n"), uk);
    assert.deepEqual(parseLimits("LINEV_MIN=$(rm -rf /)\n"), uk);
    assert.deepEqual(parseLimits(null), uk);
});

test("parseLimits handles other regions", () => {
    // EN 50160 style 230 V +/-10 %
    assert.deepEqual(parseLimits("LINEV_MIN=207.0\nLINEV_MAX=253.0\n"),
                     { min: 207, max: 253, nominal: 230, isDefault: false });
    // ANSI C84.1 Range A, 120 V base
    assert.deepEqual(parseLimits("LINEV_MIN=114.0\nLINEV_MAX=126.0\nLINEV_NOMINAL=120\n"),
                     { min: 114, max: 126, nominal: 120, isDefault: false });
    // nominal missing and 230 outside the range: use the midpoint
    assert.equal(parseLimits("LINEV_MIN=114\nLINEV_MAX=126\n").nominal, 120);
    // nominal outside the range is ignored
    assert.equal(parseLimits("LINEV_MIN=207\nLINEV_MAX=253\nLINEV_NOMINAL=300\n").nominal, 230);
});

test("pickFiles selects by day and validates names", () => {
    const names = [
        "apcupsd.linev", "apcupsd.linev-20261127", "apcupsd.linev-20261126.gz",
        "apcupsd.linev-20261101.gz", "apcupsd.linev-20261127.gz", "apcupsd.events",
        "apcupsd.linev-2026112;rm", "../apcupsd.linev-20261127", "",
    ];
    const from = new Date(2026, 10, 27, 0, 0, 0).getTime();
    const to = new Date(2026, 10, 28, 12, 0, 0).getTime();
    const picked = pickFiles(names, from, to, to);
    assert.deepEqual(picked.map(f => f.name),
                     ["apcupsd.linev-20261126.gz", "apcupsd.linev-20261127", "apcupsd.linev"]);
    assert.equal(picked[0].gz, true);
    assert.equal(picked[2].current, true);
});

test("pickFiles skips today's file for an old range", () => {
    const from = new Date(2026, 10, 1).getTime();
    const to = new Date(2026, 10, 2).getTime();
    const picked = pickFiles(["apcupsd.linev", "apcupsd.linev-20261101.gz"], from, to, to + 10 * DAY_MS);
    assert.deepEqual(picked.map(f => f.name), ["apcupsd.linev-20261101.gz"]);
});

test("timeTicks stays within the range and count", () => {
    const from = new Date(2026, 10, 28, 0, 0, 0).getTime();
    const to = from + DAY_MS;
    const { step, ticks } = timeTicks(from, to, 8);
    assert.ok(ticks.length <= 9 && ticks.length >= 4);
    assert.equal(step, 3 * 3600e3);
    assert.ok(ticks.every(t => t >= from && t <= to));
});

test("valueRange always shows both limits", () => {
    assert.deepEqual(valueRange({ min: 230, max: 240 }), { lo: 210, hi: 260 });
    assert.deepEqual(valueRange({ min: 190, max: 270 }), { lo: 185, hi: 275 });
    assert.deepEqual(valueRange({ min: NaN, max: NaN }), { lo: 210, hi: 260 });
});

test("formatDuration", () => {
    assert.equal(formatDuration(42000), "42 s");
    assert.equal(formatDuration(3900e3), "1 h 5 min");
    assert.equal(formatDuration(DAY_MS + 3600e3), "1 d 1 h");
});

test("parseStatus reads apcaccess output", () => {
    const f = parseStatus("APC      : 001,036,0866\nMODEL    : Back-UPS XS 1000M \nLINEV    : 230.0 Volts\nSTATUS   : ONLINE \n");
    assert.equal(f.get("MODEL"), "Back-UPS XS 1000M");
    assert.equal(f.get("LINEV"), "230.0 Volts");
    assert.equal(f.get("STATUS"), "ONLINE");
});

test("LiveFeed joins lines split across chunks", () => {
    const s = new Series();
    const feed = new LiveFeed(s);
    const text = line(0, "230.0", "START") + "\n" + line(5, "232.0", "CHANGE") + "\n";
    // split at every possible point, including inside the tab-separated fields
    for (let cut = 1; cut < text.length; cut++) {
        const s2 = new Series();
        const f2 = new LiveFeed(s2);
        f2.push(text.slice(0, cut));
        f2.push(text.slice(cut));
        assert.deepEqual(s2.v, [230, 232], "cut at " + cut);
        assert.equal(s2.malformed, 0);
    }
    feed.push(text.slice(0, 7));
    assert.equal(s.length, 0);
    assert.equal(feed.partial.length, 7);
});

test("LiveFeed skips lines already loaded from the files", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(10, "232.0", "CHANGE")]);
    const feed = new LiveFeed(s);
    // tail was started before the files were read, so it repeats the last lines
    feed.push([line(0, "230.0", "START"), line(10, "232.0", "CHANGE"), line(20, "234.0", "CHANGE")].join("\n") + "\n");
    assert.deepEqual(s.v, [230, 232, 234]);
    assert.equal(feed.added, 1);
    assert.equal(feed.skipped, 2);
});

test("LiveFeed keeps END and START that share a timestamp at rotation", () => {
    const s = seriesOf([line(0, "230.0", "START"), line(86400, "230.0", "END")]);
    const feed = new LiveFeed(s);
    feed.push(line(86400, "230.0", "START") + "\n" + line(86401, "232.0", "CHANGE") + "\n");
    assert.deepEqual(s.tag, ["START", "END", "START", "CHANGE"]);
    // a repeat of the same START is still dropped
    feed.push(line(86400, "230.0", "START") + "\n");
    assert.equal(s.length, 4);
});

test("LiveFeed counts malformed lines and stays in time order", () => {
    const s = seriesOf([line(0, "230.0", "START")]);
    const feed = new LiveFeed(s);
    feed.push("garbage\n" + line(5, "232.0", "CHANGE") + "\n");
    assert.equal(s.malformed, 1);
    assert.equal(s.ordered, true);
    assert.deepEqual(s.v, [230, 232]);
});

test("Series marks out-of-order records and sort() fixes them", () => {
    const s = seriesOf([line(10, "232.0", "CHANGE")]);
    assert.equal(s.ordered, true);
    s.add(parseLine(line(5, "230.0", "START")));
    assert.equal(s.ordered, false);
    s.sort();
    assert.equal(s.ordered, true);
    assert.deepEqual(s.v, [230, 232]);
});

test("pickEventFiles accepts only apcupsd event file names", () => {
    const names = [
        "apcupsd.events", "apcupsd.events-20261206", "apcupsd.events-20261129.gz",
        "apcupsd.linev", "apcupsd.events;rm", "../apcupsd.events", "apcupsd.events-1", "",
    ];
    assert.deepEqual(pickEventFiles(names), [
        { name: "apcupsd.events", gz: false },
        { name: "apcupsd.events-20261206", gz: false },
        { name: "apcupsd.events-20261129.gz", gz: true },
    ]);
});
