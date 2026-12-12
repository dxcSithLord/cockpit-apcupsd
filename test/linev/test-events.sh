#!/usr/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Behaviour tests for the EVENT lines that linev/apcupsd-linev-monitor writes
# (docs/requirements-chart-features.md, R4 and "Interface details"):
#   status events  a change of trimmed STATUS, or a numeric rise in NUMXFERS,
#                  written after that sample's usual record
#   file events    new lines of EVENTSFILE, written once each
# Runs against the mock UPS. EVENTSFILE is a temporary file. Takes about two
# minutes (the monitor polls once a second).
set -euo pipefail

here=$(cd "${0%/*}" && pwd)
monitor="$here/../../linev/apcupsd-linev-monitor"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export MOCK_DIR="$work" APCACCESS="$here/mock-apcaccess" LOGFILE="$work/out.log" \
    EVENTSFILE="$work/apcupsd.events"
failures=0
EV='*** EVENT ***'

# data records only (6 fields), tags space separated
tags() { awk -F'\t' -v ev="$EV" '$6 != ev { print $6 }' "$1" | paste -sd' ' -; }
# detail (field 7) of each EVENT line, joined with |
details() { awk -F'\t' -v ev="$EV" '$6 == ev { print $7 }' "$1" | paste -sd'|' -; }
# "ts|linev|battv|bcharge|loadpct" of each EVENT line, joined with |
event_values() { awk -F'\t' -v ev="$EV" '$6 == ev { print $1 "|" $2 "|" $3 "|" $4 "|" $5 }' "$1" | paste -sd'|' -; }
# lines with the wrong field count: an EVENT line has 7, every data line 6
malformed() { awk -F'\t' -v ev="$EV" '($6 == ev) ? NF != 7 : NF != 6' "$@" | wc -l; }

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
settle() { sleep 2; }   # longer than one poll: the monitor has read the file

# Each scenario writes the sequences it needs. Earlier files must not leak.
reset() { rm -f "$work"/seq "$work"/status "$work"/numxfers "$work"/lastxfer; : > "$EVENTSFILE"; }
put() { printf '%s\n' "${@:2}" > "$work/$1"; }   # put NAME VALUE...

# --- A: a STATUS change writes one EVENT and no data record -------------------
reset
put seq 230.0 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONBATT ONBATT ONBATT
put numxfers 0
put lastxfer "No transfers since turnon" "No transfers since turnon" "Low line voltage"
start; wait_count 5
kill -TERM "$pid"; wait "$pid"
expect "status change: data tags unchanged" "$(tags "$LOGFILE")" "START STOP"
expect "status change: one event, with the same call's LASTXFER" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Low line voltage"
expect "status change: event carries the sample's values" \
    "$(awk -F'\t' -v ev="$EV" '$6 == ev { print $2 "|" $3 "|" $4 "|" $5 }' "$LOGFILE" | paste -sd'|' -)" \
    "230.0|27.2|100.0|8.0"
expect "status change: field counts" "$(malformed "$LOGFILE")" "0"

# --- B: NUMXFERS rises with STATUS unchanged -----------------------------------
reset
put seq 230.0 230.0 230.0 230.0 230.0
put numxfers 3 3 4 4 4
put lastxfer "No transfers since turnon" "No transfers since turnon" "Automatic or explicit self test"
start; wait_count 5
kill -TERM "$pid"; wait "$pid"
expect "NUMXFERS rise: data tags unchanged" "$(tags "$LOGFILE")" "START STOP"
expect "NUMXFERS rise: one event; STATUS trimmed" "$(details "$LOGFILE")" \
    "UPS status ONLINE; last transfer: Automatic or explicit self test"
expect "NUMXFERS rise: field counts" "$(malformed "$LOGFILE")" "0"

# --- C: STATUS change and NUMXFERS rise on one call: exactly one EVENT --------
reset
put seq 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONBATT ONBATT
put numxfers 0 0 1 1
put lastxfer "Low line voltage"
start; wait_count 4
kill -TERM "$pid"; wait "$pid"
expect "both on one call: exactly one event" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Low line voltage"
expect "both on one call: field counts" "$(malformed "$LOGFILE")" "0"

# --- D: the first good sample writes no EVENT (later change still does) -------
reset
put seq 230.0 230.0 230.0 230.0
put status ONBATT ONBATT ONLINE ONLINE
put numxfers 5
put lastxfer "Low line voltage"
start; wait_count 4
kill -TERM "$pid"; wait "$pid"
expect "first sample: no event for it, one for the later change" "$(details "$LOGFILE")" \
    "UPS status ONLINE; last transfer: Low line voltage"
expect "first sample: data tags unchanged" "$(tags "$LOGFILE")" "START STOP"

# --- E: COMMLOST recovery is a baseline, not an event -------------------------
# The recovery sample has a new STATUS and NUMXFERS; neither is an event. The
# change after it is.
reset
put seq 230.0 230.0 230.0 230.0 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONLINE COMMLOST ONBATT ONBATT ONLINE ONLINE
put numxfers 5 5 5 5 6 6 7 7
put lastxfer "Low line voltage"
start; wait_count 8
kill -TERM "$pid"; wait "$pid"
expect "COMMLOST recovery: data tags" "$(tags "$LOGFILE")" "START HOLD COMMLOST START STOP"
expect "COMMLOST recovery: one event, after recovery" "$(details "$LOGFILE")" \
    "UPS status ONLINE; last transfer: Low line voltage"
expect "COMMLOST recovery: field counts" "$(malformed "$LOGFILE")" "0"

# --- F: STATUS is compared trimmed -------------------------------------------
# "ONLINE " with a trailing space is the same status (the mock adds one more).
reset
put seq 230.0 230.0 230.0 230.0 230.0
put status "ONLINE" "ONLINE " "ONLINE" "ONBATT" "ONBATT"
put numxfers 0
put lastxfer "Low line voltage"
start; wait_count 5
kill -TERM "$pid"; wait "$pid"
expect "trimmed STATUS: only the real change is an event" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Low line voltage"

# --- G: an event does not change HOLD: the sample it came from is still held --
# The HOLD before CHANGE is written at the time of the last held sample, which is
# the event's sample.
reset
put seq 230.0 230.0 230.0 230.0 232.0
put status ONLINE ONLINE ONLINE ONBATT ONBATT
put numxfers 0
put lastxfer "Low line voltage"
start; wait_count 5
kill -TERM "$pid"; wait "$pid"
expect "event does not affect HOLD: tags" "$(tags "$LOGFILE")" "START HOLD CHANGE STOP"
expect "event does not affect HOLD: HOLD has the event's time" \
    "$(awk -F'\t' '$6 == "HOLD" { print $1 }' "$LOGFILE")" \
    "$(awk -F'\t' -v ev="$EV" '$6 == ev { print $1 }' "$LOGFILE")"

# --- H: hostile LASTXFER is sanitised: no command runs, one line, valid bytes --
# Tab and control bytes become spaces; $(), backticks, ; and %s%n are kept as text.
c1="$work/canary-1" c2="$work/canary-2"
hostile="Low"$'\t'"line"$'\x01'"x \$(touch $c1) \`touch $c2\`; %s%n"$'\x7f'
reset
put seq 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONBATT ONBATT
put lastxfer "$hostile"
start; wait_count 4
kill -TERM "$pid"; wait "$pid"
expect "hostile LASTXFER: sanitised detail" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Low line x \$(touch $c1) \`touch $c2\`; %s%n"
expect "hostile LASTXFER: field counts" "$(malformed "$LOGFILE")" "0"
expect "hostile LASTXFER: no command ran" "$(find "$work" -name 'canary-*' | wc -l)" "0"

# --- I: DETAIL is cut to 200 characters ---------------------------------------
long=$(printf 'y%.0s' {1..250})
reset
put seq 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONBATT ONBATT
put lastxfer "$long"
start; wait_count 4
kill -TERM "$pid"; wait "$pid"
full="UPS status ONBATT; last transfer: $long"
expect "long LASTXFER: DETAIL is the first 200 characters" "$(details "$LOGFILE")" "${full:0:200}"

# --- J: missing LASTXFER is Unknown; an unrecognised one is kept as text ------
reset
put seq 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONBATT ONBATT
start; wait_count 4
kill -TERM "$pid"; wait "$pid"
expect "missing LASTXFER: detail says Unknown" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Unknown"

reset
put seq 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONBATT ONBATT
put lastxfer "Mains went wobbly"
start; wait_count 4
kill -TERM "$pid"; wait "$pid"
expect "unrecognised LASTXFER: no whitelist, kept as text" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Mains went wobbly"

# --- K: missing NUMXFERS is tolerated -------------------------------------------
reset
put seq 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONBATT ONBATT
put lastxfer "Low line voltage"
start; wait_count 4
kill -TERM "$pid"; wait "$pid"
expect "missing NUMXFERS: one event from STATUS" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Low line voltage"
expect "missing NUMXFERS: field counts" "$(malformed "$LOGFILE")" "0"

# --- L: a non-numeric NUMXFERS is not a rise ------------------------------------
# Inferred from "a numeric rise". Only the STATUS change makes an event.
reset
put seq 230.0 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONLINE ONBATT ONBATT
put numxfers "n/a"
put lastxfer "Low line voltage"
start; wait_count 5
kill -TERM "$pid"; wait "$pid"
expect "non-numeric NUMXFERS: only the STATUS change is an event" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Low line voltage"

# --- M: rotation after an EVENT: END and START keep six fields -----------------
reset
put seq 230.0 230.0 230.0 230.0 230.0 230.0 230.0 230.0
put status ONLINE ONLINE ONBATT ONBATT ONBATT ONBATT ONBATT ONBATT
put numxfers 0
put lastxfer "Low line voltage"
start; wait_count 4
mv "$LOGFILE" "$LOGFILE.rotated"; : > "$LOGFILE"; kill -HUP "$pid"
wait_count 7
kill -TERM "$pid"; wait "$pid"
expect "rotation after EVENT: old file data tags" "$(tags "$LOGFILE.rotated")" "START END"
expect "rotation after EVENT: old file keeps its event" "$(details "$LOGFILE.rotated")" \
    "UPS status ONBATT; last transfer: Low line voltage"
expect "rotation after EVENT: END and START have 6 fields" \
    "$(awk -F'\t' '($6 == "END" || $6 == "START") && NF != 6' "$LOGFILE.rotated" "$LOGFILE" | wc -l)" "0"
expect "rotation after EVENT: field counts" "$(malformed "$LOGFILE.rotated" "$LOGFILE")" "0"

# --- N: lines already in EVENTSFILE at start are not written; new ones are -----
reset
printf '%s\n' "2026-11-29 16:44:56 +0000  Power failure." > "$EVENTSFILE"
put seq 230.0 230.0 230.0 230.0 230.0 230.0
start; wait_count 2
printf '%s\n' "2026-11-29 16:45:10 +0000  Running on UPS batteries." >> "$EVENTSFILE"
wait_count 5
kill -TERM "$pid"; wait "$pid"
expect "file event: only the new line, once, with its own time" "$(details "$LOGFILE")" \
    "Running on UPS batteries."
expect "file event: time and NA values" "$(event_values "$LOGFILE")" \
    "2026-11-29 16:45:10 +0000|NA|NA|NA|NA"
expect "file event: data tags unchanged" "$(tags "$LOGFILE")" "START STOP"

# --- O: truncating EVENTSFILE: lines after the truncation are still written ----
reset
put seq 230.0 230.0 230.0 230.0 230.0 230.0 230.0 230.0
start; wait_count 2
printf '%s\n' "2026-11-29 16:50:01 +0000  Power failure." >> "$EVENTSFILE"
settle
: > "$EVENTSFILE"
printf '%s\n' "2026-11-29 16:50:20 +0000  Running on UPS batteries." >> "$EVENTSFILE"
wait_count 8
kill -TERM "$pid"; wait "$pid"
expect "truncated file: each line written once" "$(details "$LOGFILE")" \
    "Power failure.|Running on UPS batteries."

# --- P: trimming EVENTSFILE: the kept line is not written again ---------------
reset
put seq 230.0 230.0 230.0 230.0 230.0 230.0 230.0 230.0
start; wait_count 2
printf '%s\n' "2026-11-29 16:50:01 +0000  Power failure." >> "$EVENTSFILE"
printf '%s\n' "2026-11-29 16:50:20 +0000  Running on UPS batteries." >> "$EVENTSFILE"
settle
tail -n1 "$EVENTSFILE" > "$work/kept" && cat "$work/kept" > "$EVENTSFILE"
printf '%s\n' "2026-11-29 16:51:30 +0000  Mains returned. No longer on UPS batteries." >> "$EVENTSFILE"
wait_count 8
kill -TERM "$pid"; wait "$pid"
expect "trimmed file: no line written twice, new line written" "$(details "$LOGFILE")" \
    "Power failure.|Running on UPS batteries.|Mains returned. No longer on UPS batteries."

# --- Q: file events are written during COMMLOST -------------------------------
reset
put seq 230.0 230.0 230.0 230.0 230.0 230.0
put status ONLINE ONLINE COMMLOST COMMLOST ONLINE ONLINE
start; wait_count 3
printf '%s\n' "2026-11-29 16:52:00 +0000  Running on UPS batteries." >> "$EVENTSFILE"
wait_count 6
kill -TERM "$pid"; wait "$pid"
expect "file event during COMMLOST: written" "$(details "$LOGFILE")" "Running on UPS batteries."
expect "file event during COMMLOST: data tags" "$(tags "$LOGFILE")" "START HOLD COMMLOST START STOP"

# --- R: a missing EVENTSFILE is ignored; status events still work -------------
reset
rm -f "$EVENTSFILE"
put seq 230.0 230.0 230.0
put status ONLINE ONBATT ONBATT
put lastxfer "Low line voltage"
start; wait_count 3
kill -TERM "$pid"; wait "$pid"
expect "missing EVENTSFILE: status event still written" "$(details "$LOGFILE")" \
    "UPS status ONBATT; last transfer: Low line voltage"

# --- S: lines that are not events are ignored; a tab in a message is sanitised -
reset
put seq 230.0 230.0 230.0 230.0 230.0
start; wait_count 2
{
    printf '%s\n' "2026-11-29 16:51:00 +0000  Mains"$'\t'"back"$'\x01'" now"
    printf '%s\n' "2026-11-29 16:51:01 +0000  "$'\x01\x02'
    printf '%s\n' "not an event line"
    printf '%s\n' "2026-11-29 16:51:02 +0000 Power failure."
} >> "$EVENTSFILE"
wait_count 5
kill -TERM "$pid"; wait "$pid"
expect "file events: tab and control bytes sanitised, empty and other lines ignored" \
    "$(details "$LOGFILE")" "Mains back  now"
expect "file events: field counts" "$(malformed "$LOGFILE")" "0"

# --- U: hostile text in EVENTSFILE is only ever text ---------------------------
# The line is used as an array key by the monitor, so no part of it may run.
c3="$work/canary-3" c4="$work/canary-4"
evil="x[\$(touch $c3)] \$(touch $c4) \`touch $c4\` ] @ *"
reset
put seq 230.0 230.0 230.0 230.0 230.0
start; wait_count 2
printf '%s\n' "2026-11-29 16:53:00 +0000  $evil" >> "$EVENTSFILE"
wait_count 5
kill -TERM "$pid"; wait "$pid"
expect "hostile events line: kept as text" "$(details "$LOGFILE")" "$evil"
expect "hostile events line: no command ran" "$(find "$work" -name 'canary-*' | wc -l)" "0"

# --- T: invalid EVENTSFILE values are rejected like LOGFILE --------------------
for bad in "EVENTSFILE=relative/events" "EVENTSFILE=/tmp/../events" "EVENTSFILE=/x y" "EVENTSFILE=/x;rm"; do
    rc=0; env "$bad" timeout 3 "$monitor" >/dev/null 2>&1 || rc=$?
    # die() exits 1; 124 would mean it was accepted and ran until the timeout
    if (( rc == 1 )); then result=rejected; else result="accepted (rc=$rc)"; fi
    expect "reject $bad" "$result" "rejected"
done

if (( failures )); then echo "$failures test(s) failed"; exit 1; fi
echo "all event tests passed"
