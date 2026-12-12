#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// End-to-end check of the page's live mode, without a browser: does what
// src/apcupsd.js does (start `tail -F -n 0`, then read the file, then merge
// with LiveFeed), feeding tail's output in random-sized pieces so lines are
// split. On SIGTERM it compares what it collected with the log files on disk.
//
// usage: live-consumer.mjs <logfile>     (rotated files: <logfile>.1, .2, ...)

import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { LiveFeed, Series, parseLine } from "../../src/linev-core.js";

const logfile = process.argv[2];
const pending = [];
let feed = null;

function pushRandomPieces(chunk) {
    for (let i = 0; i < chunk.length;) {
        const n = 1 + Math.floor(Math.random() * 40);
        feed.push(chunk.slice(i, i + n));
        i += n;
    }
}

const tail = spawn("tail", ["-F", "-n", "0", "--", logfile], { stdio: ["ignore", "pipe", "ignore"] });
tail.stdout.setEncoding("utf8");
tail.stdout.on("data", chunk => (feed ? pushRandomPieces(chunk) : pending.push(chunk)));

// like the page: read the file a little after tail has started
setTimeout(() => {
    const series = new Series();
    series.addText(readFileSync(logfile, "utf8"));
    feed = new LiveFeed(series);
    for (const chunk of pending)
        pushRandomPieces(chunk);
}, 500);

process.on("SIGTERM", () => {
    tail.kill();
    setTimeout(check, 200);
});

function key(t, tag, v) { return t + "|" + tag + "|" + v }
function evKey(t, detail) { return t + "|" + detail }

// multiset difference: keys in `live` but not `disk` (extra), and the reverse (missing)
function diff(live, disk) {
    const count = new Map();
    for (const k of disk) count.set(k, (count.get(k) || 0) + 1);
    const extra = [];
    for (const k of live) {
        if (count.get(k)) count.set(k, count.get(k) - 1);
        else extra.push(k);
    }
    const missing = [...count].flatMap(([k, n]) => Array(n).fill(k));
    return { missing, extra };
}

function check() {
    const s = feed.series;
    const live = s.t.map((t, i) => key(t, s.tag[i], s.v[i]));
    const dir = dirname(logfile);
    const base = basename(logfile);
    const files = readdirSync(dir)
            .filter(f => f === base || f.startsWith(base + "."))
            .sort((a, b) => (a === base) - (b === base) || Number(a.split(".").pop()) - Number(b.split(".").pop()));
    const disk = [];
    const diskEv = [];
    for (const f of files)
        for (const line of readFileSync(join(dir, f), "utf8").split("\n"))
            if (line) {
                const r = parseLine(line);
                if (r.tag === "EVENT") diskEv.push(evKey(r.t, r.detail));
                else disk.push(key(r.t, r.tag, r.linev));
            }

    const { missing, extra } = diff(live, disk);
    const missingNotEnd = missing.filter(k => !k.includes("|END|"));
    // events are not records: compared on their own, by time and detail
    const liveEv = (s.events ?? []).map(e => evKey(e.t, e.detail));
    const ev = diff(liveEv, diskEv);
    // records before tail started are loaded from the file, so live must
    // cover everything from the first record onwards
    const ordered = s.t.every((t, i) => i === 0 || s.t[i - 1] <= t);
    const result = {
        files: files.length,
        disk: disk.length,
        live: live.length,
        missingEnd: missing.length - missingNotEnd.length,
        missingOther: missingNotEnd,
        extra,
        events: { disk: diskEv.length, live: liveEv.length, missing: ev.missing, extra: ev.extra },
        malformed: s.malformed,
        ordered,
    };
    console.log(JSON.stringify(result));
    // the test injects two events (see test-live.sh); fewer means none were copied
    const ok = !missingNotEnd.length && !extra.length && !s.malformed && ordered && files.length > 1
        && diskEv.length >= 2 && !ev.missing.length && !ev.extra.length;
    process.exit(ok ? 0 : 1);
}
