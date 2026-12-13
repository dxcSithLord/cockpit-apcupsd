#!/usr/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Tests for linev/apcupsd-linev-migrate against a scratch root holding the
# files a manual install left behind.
set -euo pipefail

here=$(cd "${0%/*}" && pwd)
migrate="$here/../../linev/apcupsd-linev-migrate"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export ROOT=$root
failures=0

expect() {
    if [[ $2 == "$3" ]]; then printf 'ok   %s\n' "$1"
    else printf 'FAIL %s\n     expected: %s\n     actual:   %s\n' "$1" "$3" "$2"; failures=$((failures + 1)); fi
}

legacy_root() {
    rm -rf "${root:?}"/*
    mkdir -p "$root"/etc/systemd/system "$root"/etc/tmpfiles.d "$root"/usr/local/sbin \
             "$root"/usr/local/share/doc/apcupsd-linev "$root"/etc/logrotate.d "$root"/etc/sysconfig
    echo "ExecStart=/usr/local/sbin/apcupsd-linev-monitor" > "$root/etc/systemd/system/apcupsd-linev.service"
    echo "ExecStart=/usr/sbin/logrotate /etc/logrotate.d/apcupsd-linev" > "$root/etc/systemd/system/apcupsd-linev-rotate.service"
    echo "Description=Daily midnight rotation of apcupsd LINEV log (apcupsd-linev)" > "$root/etc/systemd/system/apcupsd-linev-rotate.timer"
    echo "f /var/log/apcupsd.linev 0640 apcmon apcmon - -" > "$root/etc/tmpfiles.d/apcupsd-linev.conf"
    printf '#!/usr/bin/bash\n# apcupsd-linev-monitor\n' > "$root/usr/local/sbin/apcupsd-linev-monitor"
    echo "# apcupsd-linev — Architecture" > "$root/usr/local/share/doc/apcupsd-linev/ARCHITECTURE.md"
    printf '/var/log/apcupsd.linev {\n        create 0640 apcmon apcmon\n}\n' > "$root/etc/logrotate.d/apcupsd-linev"
    echo "LINEV_MIN=210.0" > "$root/etc/sysconfig/apcupsd-linev"
    chmod 0640 "$root/etc/sysconfig/apcupsd-linev"
    # not ours: must be left alone
    echo "something else" > "$root/etc/systemd/system/other.service"
}

# --- 1: --check changes nothing ------------------------------------------------
legacy_root
out=$("$migrate" --check)
expect "--check reports legacy unit" "$(grep -c 'legacy file: /etc/systemd/system/apcupsd-linev.service' <<< "$out")" "1"
expect "--check moves nothing" "$(test -f "$root/etc/systemd/system/apcupsd-linev.service" && echo present)" "present"
expect "--check leaves mode" "$(stat -c %a "$root/etc/sysconfig/apcupsd-linev")" "640"

# --- 2: real run backs everything up -------------------------------------------
"$migrate" > "$root/out.txt"
backups=("$root"/var/lib/apcupsd-linev/legacy-backup-*)
backup=${backups[0]}
moved=0
for p in /etc/systemd/system/apcupsd-linev.service /etc/systemd/system/apcupsd-linev-rotate.service \
         /etc/systemd/system/apcupsd-linev-rotate.timer /etc/tmpfiles.d/apcupsd-linev.conf \
         /usr/local/sbin/apcupsd-linev-monitor /usr/local/share/doc/apcupsd-linev/ARCHITECTURE.md \
         /etc/logrotate.d/apcupsd-linev; do
    if [[ ! -e $root$p && -f $backup$p ]]; then moved=$((moved + 1)); else echo "     not moved: $p"; fi
done
expect "legacy files moved to backup" "$moved" "7"
expect "empty legacy doc dir removed" "$(test -d "$root/usr/local/share/doc/apcupsd-linev" && echo present || echo gone)" "gone"
expect "settings kept, made 0644" "$(stat -c %a "$root/etc/sysconfig/apcupsd-linev") $(cat "$root/etc/sysconfig/apcupsd-linev")" "644 LINEV_MIN=210.0"
expect "unrelated file untouched" "$(cat "$root/etc/systemd/system/other.service")" "something else"

# --- 3: second run is a no-op ---------------------------------------------------
expect "second run: nothing to migrate" "$("$migrate")" "apcupsd-linev-migrate: nothing to migrate"

# --- 4: rpm kept the old logrotate rule and wrote .rpmnew -----------------------
legacy_root
printf '/var/log/apcupsd.linev {\n        create 0640 apcmon apclog\n}\n' > "$root/etc/logrotate.d/apcupsd-linev.rpmnew"
"$migrate" > /dev/null
expect "rpmnew logrotate rule put in place" "$(grep -c 'apcmon apclog' "$root/etc/logrotate.d/apcupsd-linev")" "1"
expect "no rpmnew left" "$(test -e "$root/etc/logrotate.d/apcupsd-linev.rpmnew" && echo left || echo none)" "none"

# --- 5: packaged files are never touched ----------------------------------------
legacy_root
rm -f "$root"/etc/systemd/system/apcupsd-linev* "$root/etc/logrotate.d/apcupsd-linev"
printf '/var/log/apcupsd.linev {\n        create 0640 apcmon apclog\n}\n' > "$root/etc/logrotate.d/apcupsd-linev"
"$migrate" > /dev/null
expect "current logrotate rule kept" "$(grep -c 'apcmon apclog' "$root/etc/logrotate.d/apcupsd-linev")" "1"

# --- 6: the retired midnight timer is stopped and its units removed -------------
for units in usr/lib/systemd/system usr/local/lib/systemd/system; do
    legacy_root
    rm -f "$root"/etc/systemd/system/apcupsd-linev*
    mkdir -p "$root/$units"
    echo "# apcupsd-linev-rotate.timer" > "$root/$units/apcupsd-linev-rotate.timer"
    echo "ExecStart=/usr/sbin/logrotate /etc/logrotate.d/apcupsd-linev" > "$root/$units/apcupsd-linev-rotate.service"
    echo "ExecStart=/usr/libexec/apcupsd-linev-monitor" > "$root/$units/apcupsd-linev.service"
    out=$("$migrate")
    expect "$units: timer disabled" "$(grep -c 'systemctl disable --now apcupsd-linev-rotate.timer' <<< "$out")" "1"
    expect "$units: retired units removed" "$(ls "$root/$units")" "apcupsd-linev.service"
done

# --- 7: the retired timer is never enabled again --------------------------------
legacy_root
out=$("$migrate")
expect "manual install: timer disabled" "$(grep -c 'systemctl disable --now apcupsd-linev-rotate.timer' <<< "$out")" "1"
expect "only the monitor can be re-enabled" "$(grep '^UNITS=' "$migrate")" "UNITS=(apcupsd-linev.service)"

if (( failures )); then echo "$failures test(s) failed"; exit 1; fi
echo "all migration tests passed"
