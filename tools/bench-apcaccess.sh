#!/usr/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Compare three ways of reading the four values the monitor needs from a
# running apcupsd. Run on the UPS host (read-only; about 1 600 apcaccess calls
# with the default 200 samples, so a few seconds).
#
#   A  apcaccess status, then one bash loop over every line   (what the monitor does)
#   B  apcaccess status | grep (keep 5 lines), then the loop
#   C  apcaccess -p FIELD -u, once per field (4 calls)
#
# usage: tools/bench-apcaccess.sh [samples]
set -euo pipefail
export LC_ALL=C

APCACCESS=${APCACCESS:-/usr/sbin/apcaccess}
NIS_HOST=${NIS_HOST:-127.0.0.1:3551}
N=${1:-200}
[[ $N =~ ^[0-9]{1,5}$ && $N -ge 1 ]] || { echo "usage: ${0##*/} [samples 1-99999]" >&2; exit 2; }
FIELDS=(LINEV BATTV BCHARGE LOADPCT)

parse() {  # same loop as linev/apcupsd-linev-monitor read_ups()
    local key val
    LINEV='' BATTV='' BCHARGE='' LOADPCT=''
    while IFS=: read -r key val; do
        key=${key//[[:space:]]/}
        val=${val#"${val%%[![:space:]]*}"}
        case $key in
            LINEV)   LINEV=${val%%[[:space:]]*} ;;
            BATTV)   BATTV=${val%%[[:space:]]*} ;;
            BCHARGE) BCHARGE=${val%%[[:space:]]*} ;;
            LOADPCT) LOADPCT=${val%%[[:space:]]*} ;;
        esac
    done <<< "$1"
}

way_a() { parse "$("$APCACCESS" status "$NIS_HOST")"; }
way_b() { parse "$("$APCACCESS" status "$NIS_HOST" | grep -E '^(STATUS|LINEV|BATTV|BCHARGE|LOADPCT) ')"; }
way_c() {
    LINEV=$("$APCACCESS" -h "$NIS_HOST" -p LINEV -u)
    BATTV=$("$APCACCESS" -h "$NIS_HOST" -p BATTV -u)
    BCHARGE=$("$APCACCESS" -h "$NIS_HOST" -p BCHARGE -u)
    LOADPCT=$("$APCACCESS" -h "$NIS_HOST" -p LOADPCT -u)
}

timeit() {  # label function
    local t0 t1 i us
    t0=$EPOCHREALTIME
    for (( i = 0; i < N; i++ )); do "$2"; done
    t1=$EPOCHREALTIME
    us=$(( (${t1/./} - ${t0/./}) / N ))
    printf '%-42s %8d us/sample   %s\n' "$1" "$us" "${LINEV:-?} ${BATTV:-?} ${BCHARGE:-?} ${LOADPCT:-?}"
}

"$APCACCESS" status "$NIS_HOST" >/dev/null || { echo "apcaccess cannot reach apcupsd at $NIS_HOST" >&2; exit 1; }
echo "apcaccess: $APCACCESS   NIS: $NIS_HOST   samples: $N   fields: ${FIELDS[*]}"
echo "lines in one status reply: $("$APCACCESS" status "$NIS_HOST" | wc -l)"
timeit "A status + loop over all lines (monitor)" way_a
timeit "B status | grep + loop over 5 lines" way_b
timeit "C apcaccess -p per field (4 calls)" way_c
