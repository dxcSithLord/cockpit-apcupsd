// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for preset ranges, report file names and durations in
// src/linev-core.js (run with: node --test test/unit/)

import assert from "node:assert/strict";
import { test } from "node:test";

import * as core from "../../src/linev-core.js";

const NOW = new Date(2026, 11, 12, 17, 30, 15).getTime(); // local time

test("presetRange: today starts at local midnight", () => {
    assert.equal(core.presetRange("today", NOW), new Date(2026, 11, 12).getTime());
});

test("presetRange: week, month and all look back from now", () => {
    assert.equal(core.presetRange("week", NOW), NOW - 7 * core.DAY_MS);
    assert.equal(core.presetRange("month", NOW), NOW - 30 * core.DAY_MS);
    // "all" stays just inside the longest range the page accepts
    assert.equal(core.presetRange("all", NOW), NOW - core.MAX_RANGE_MS + 60000);
    assert.equal(core.MAX_RANGE_MS, 32 * core.DAY_MS);
});

test("presetRange returns null for an unknown name", () => {
    for (const name of ["", "year", "constructor", "__proto__"])
        assert.equal(core.presetRange(name, NOW), null, name);
});

test("reportName is the start as logged and the length in seconds", () => {
    const from = Date.UTC(2026, 11, 5, 8, 18, 0);
    assert.equal(core.reportName("2026-12-05 08:18:00 +0000", from, from + 33101e3),
                 "ups-report-20261205T081800-33101s.html");
});

test("reportName numbers later copies", () => {
    assert.equal(core.reportName("2026-12-05 08:18:00 +0100", 0, 60e3, 2), "ups-report-20261205T081800-60s-2.html");
});

test("preciseDuration does not round to minutes", () => {
    assert.equal(core.preciseDuration(77000), "1 min 17 s");
    assert.equal(core.preciseDuration(0), "0 s");
    assert.equal(core.preciseDuration(core.DAY_MS + 3601e3), "1 d 1 h 1 s");
});
