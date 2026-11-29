#!/usr/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# End-to-end test of live mode across log rotation: the real monitor (with a
# mock UPS), real `tail -F`, and LiveFeed (via live-consumer.mjs), with several
# rotations at random moments. The live series must match the files on disk;
# only END lines may be missing (tail can switch to the new file before END is
# written to the old one). Runs in about 15 seconds.
set -euo pipefail

here=$(cd "${0%/*}" && pwd)
monitor="$here/../../linev/apcupsd-linev-monitor"
work=$(mktemp -d)
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true; rm -rf "$work"' EXIT
export MOCK_DIR="$work" APCACCESS="$here/mock-apcaccess" LOGFILE="$work/apcupsd.linev"

for _ in $(seq 1 40); do printf '%s\n' 230.0 232.0 230.0 215.0; done > "$work/seq"
: > "$LOGFILE"
"$monitor" 2>/dev/null & mon=$!; pids+=("$mon")
sleep 2.5                                     # some records before live starts
node "$here/live-consumer.mjs" "$LOGFILE" > "$work/result.json" & live=$!; pids+=("$live")
sleep 1

for n in 1 2 3 4; do
    sleep "$(( RANDOM % 9 + 12 ))e-1"          # 1.2 .. 2.0 s
    mv "$LOGFILE" "$LOGFILE.$n"; : > "$LOGFILE"
    kill -HUP "$mon"
done
sleep 2
kill -TERM "$mon"; wait "$mon" || true        # writes STOP
sleep 1.5                                     # let tail deliver the last lines
kill -TERM "$live"
rc=0; wait "$live" || rc=$?
echo "live mode across rotation: $(cat "$work/result.json")"
if (( rc )); then echo "FAIL live mode across rotation"; exit 1; fi
echo "ok   live mode across rotation"
