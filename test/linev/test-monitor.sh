#!/usr/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Behaviour tests for linev/apcupsd-linev-monitor against a mock UPS.
# Runs in about 30 seconds (the monitor polls once a second).
set -euo pipefail

here=$(cd "${0%/*}" && pwd)
monitor="$here/../../linev/apcupsd-linev-monitor"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export MOCK_DIR="$work" APCACCESS="$here/mock-apcaccess" LOGFILE="$work/out.log"
failures=0

tags() { cut -f6 "$1" | tr '\n' ' ' | sed 's/ $//'; }

expect() {  # expect NAME ACTUAL EXPECTED
    if [[ $2 == "$3" ]]; then
        printf 'ok   %s\n' "$1"
    else
        printf 'FAIL %s\n     expected: %s\n     actual:   %s\n' "$1" "$3" "$2"
        failures=$((failures + 1))
    fi
}

wait_count() {  # wait until the mock has been called N times
    for _ in $(seq 1 100); do
        [[ $(cat "$work/count" 2>/dev/null || echo 0) -ge $1 ]] && return 0
        sleep 0.2
    done
    echo "timed out waiting for sample $1" >&2; return 1
}

start() { rm -f "$work/count" "$work"/out.log*; : > "$LOGFILE"; "$monitor" 2>/dev/null & pid=$!; }

# --- 1: changes, limits, comms loss, rotation, stop --------------------------
# 234 V is held for several seconds after the rotation (samples 15-19), so the
# new file always gets a HOLD before the change to 236 V, whatever the timing.
printf '%s\n' 230.0 230.0 230.0 232.0 230.0 217.0 215.0 215.0 219.0 219.0 \
    FAIL FAIL 234.0 234.0 234.0 234.0 234.0 234.0 234.0 236.0 > "$work/seq"
start
wait_count 15
mv "$LOGFILE" "$LOGFILE.rotated"; : > "$LOGFILE"; kill -HUP "$pid"
wait_count 22
kill -TERM "$pid"; wait "$pid"
expect "rotated file tags" "$(tags "$LOGFILE.rotated")" \
    "START HOLD CHANGE CHANGE CHANGE LOW LOW NORMAL HOLD COMMLOST START END"
expect "new file tags" "$(tags "$LOGFILE")" "START HOLD CHANGE STOP"
expect "LOW keeps the reading" "$(awk -F'\t' '$6=="LOW"{print $2; exit}' "$LOGFILE.rotated")" "215.0"
expect "COMMLOST fields are NA" "$(awk -F'\t' '$6=="COMMLOST"{print $2,$3,$4,$5}' "$LOGFILE.rotated")" "NA NA NA NA"
expect "timestamp format" \
    "$(head -n1 "$LOGFILE.rotated" | cut -f1 | grep -cE '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} [+-][0-9]{4}$')" "1"
expect "six tab-separated fields" "$(awk -F'\t' 'NF!=6' "$LOGFILE.rotated" "$LOGFILE" | wc -l)" "0"

# --- 2: hysteresis hides small moves but never limit excursions --------------
printf '%s\n' 230.0 232.0 230.0 232.0 234.0 234.0 215.0 230.0 > "$work/seq"
HYSTERESIS=2.5 start
wait_count 10
kill -TERM "$pid"; wait "$pid"
expect "hysteresis 2.5 V" "$(tags "$LOGFILE")" "START HOLD CHANGE HOLD LOW NORMAL STOP"

# --- 3: STATUS COMMLOST from apcupsd is treated as comms loss ----------------
printf '%s\n' 230.0 COMMLOST COMMLOST 230.0 > "$work/seq"
start
wait_count 6
kill -TERM "$pid"; wait "$pid"
expect "STATUS COMMLOST" "$(tags "$LOGFILE")" "START COMMLOST START STOP"

# --- 4: invalid settings are rejected -----------------------------------------
for bad in "INTERVAL=0" "INTERVAL=abc" "HYSTERESIS=-1" "LINEV_MIN=260" "NIS_HOST=bad;host" "LOGFILE=../x"; do
    rc=0; env "$bad" timeout 3 "$monitor" >/dev/null 2>&1 || rc=$?
    # die() exits 1; 124 would mean it was accepted and ran until the timeout
    if (( rc == 1 )); then result=rejected; else result="accepted (rc=$rc)"; fi
    expect "reject $bad" "$result" "rejected"
done

if (( failures )); then echo "$failures test(s) failed"; exit 1; fi
echo "all monitor tests passed"
