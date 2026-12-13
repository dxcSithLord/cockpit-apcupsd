# Architecture

cockpit-apcupsd has two parts:

1. **apcupsd-linev**: a small hardened systemd service that logs the UPS line input
   voltage only when it changes, with start and end records for each day.
2. **The Cockpit page** ("APC UPS"): live UPS status, and a chart of the logged
   voltage over any date/time range, with configurable limits drawn on it (the UK
   statutory range by default; see the README for other regions).

Neither part changes apcupsd or its own files. Both talk to apcupsd only through
its local Network Information Server (NIS) on 127.0.0.1:3551.

## Overview

```mermaid
flowchart LR
    UPS[APC UPS] -->|USB HID| APCUPSD[apcupsd<br/>NIS 127.0.0.1:3551]
    APCUPSD --> EV[/var/log/apcupsd.events/]
    EV -->|new lines| MON
    EV -->|event history| LV
    APCUPSD -->|apcaccess status, every 1 s| MON[apcupsd-linev-monitor<br/>user apcmon]
    MON -->|changes and boundaries only| LOG[/var/log/apcupsd.linev*<br/>0640 apcmon:apclog/]
    TIMER[system logrotate.timer<br/>daily] --> LR[logrotate]
    LR -->|rename + create| LOG
    LR -->|reload = SIGHUP| MON
    subgraph Cockpit[Cockpit page, logged-in user in group apclog]
        ST[Status tab<br/>apcaccess status every 5 s]
        LV[Line voltage tab<br/>read range + tail -F live]
    end
    APCUPSD --> ST
    LOG --> LV
```

## Boundary with apcupsd

apcupsd is a separate upstream project, installed from EPEL. This project depends on
it but does not configure, patch or extend it.

| | apcupsd (upstream) | This project |
|---|---|---|
| Talks to the UPS | Yes (USB HID) | No |
| Configuration | `/etc/apcupsd/apcupsd.conf` ([`apcupsd.conf(5)`][conf]) | `/etc/sysconfig/apcupsd-linev` |
| Status interface | NIS on 127.0.0.1:3551, read with `apcaccess` ([`apcaccess(8)`][apcaccess]) | Uses `apcaccess status` only |
| Event handling and shutdown | `apccontrol` and `/etc/apcupsd/*` scripts ([`apccontrol(8)`][apccontrol]) | None |
| Files written | `/var/log/apcupsd.events`, `STATFILE` (`/var/log/apcupsd.status`) | `/var/log/apcupsd.linev*` only (reads `apcupsd.events*`) |
| Log rotation | `/etc/logrotate.d/apcupsd` (events file, packaged by EPEL) | `/etc/logrotate.d/apcupsd-linev` |

The only requirement on apcupsd's side is `NETSERVER on`, which is the default; this
project recommends `NISIP 127.0.0.1` as well.

**The status file needs no rotation.** apcupsd rewrites `STATFILE` every `STATTIME`
seconds with the full `NAME : value` list; it does not append (checked on RHEL 9.9,
apcupsd 3.14.14). [`apcupsd.conf(5)`][conf] notes the file is being phased out in
favour of the NIS and `apcaccess`. This project does not read it. The history that the
status file cannot give is what `apcupsd.linev` provides.

The setup guide marks each instruction as apcupsd, OS or this project, with links to
the source documentation: [docs/setup-guide.md](docs/setup-guide.md).

## Components

| Path (installed) | Part | Purpose |
|---|---|---|
| `/usr/share/cockpit/apcupsd/` | page | `index.html`, `apcupsd.js` (UI), `linev-core.js` (pure log logic), `theme.js`, `apcupsd.css`, `vendor/patternfly/` |
| `/usr/share/metainfo/org.cockpit_project.apcupsd.metainfo.xml` | page | AppStream metadata, so software centres list the add-on |
| `/usr/libexec/apcupsd-linev-monitor` | monitor | Bash monitor: polls apcupsd, decides what to log |
| `/usr/libexec/apcupsd-linev-migrate` | monitor | Upgrade helper: backs up files from earlier manual installs (see below) |
| `/usr/lib/systemd/system/apcupsd-linev.service` | monitor | Runs the monitor as `apcmon` with systemd sandboxing |
| `/usr/lib/sysusers.d/apcupsd-linev.conf` | monitor | Declares user `apcmon` and read-only group `apclog`: the only definition of the accounts (the RPM `%pre` feeds this file to `systemd-sysusers`) |
| `/usr/lib/tmpfiles.d/apcupsd-linev.conf` | monitor | Creates `/var/log/apcupsd.linev` (0640 apcmon:apclog) if missing |
| `/etc/logrotate.d/apcupsd-linev` | monitor | Daily, 31 days, dated names, gzip, SIGHUP to the monitor |
| `/etc/sysconfig/apcupsd-linev` | both | `INTERVAL`, `HYSTERESIS`, `LINEV_MIN`, `LINEV_MAX`, `LINEV_NOMINAL`, `NIS_HOST`, `LOGFILE`; mode 0644 so the page can read the limits |

## Log format

The timestamp matches `/var/log/apcupsd.events`. The other fields are TAB-separated,
in the column order of APC PowerChute's data log, plus a tag. Lines are written
oldest first.

```text
2026-11-28 11:50:45 +0000<TAB>215.0<TAB>27.2<TAB>100.0<TAB>4.0<TAB>LOW
timestamp                     LINEV  BATTV BCHARGE LOADPCT TAG
                              (VAC)  (VDC)  (%)     (%)
```

`NA` means the value was not available: always on `COMMLOST`, and for any field
the UPS model does not report.

| Tag | Written when | Values |
|---|---|---|
| `START` | Service start; recovery after COMMLOST; first line of each new file | Current reading (at rotation: the level carried over) |
| `CHANGE` | Inside the band, moved more than `HYSTERESIS` from the logged level | Current reading |
| `HOLD` | Before a new record, if the old level lasted more than one sample | Logged level, time of its last sample |
| `LOW` / `HIGH` | **Every** sample below `LINEV_MIN` / above `LINEV_MAX` | Current reading |
| `NORMAL` | First sample back inside the band | Current reading |
| `END` | Last line of a rotated file | Logged level, rotation time |
| `COMMLOST` | apcaccess fails, times out (5 s) or reports COMMLOST; written once | `NA` |
| `STOP` | Service stopped | Logged level, stop time |

HOLD, END and STOP repeat the *logged* level, so plots stay flat even with
`HYSTERESIS` above 0.

### UPS events

An event is an **extra** line with 7 fields, so the records above are unchanged and
an older page only counts it as a skipped line:

```text
2026-12-04 13:26:45 +0000<TAB>NA<TAB>NA<TAB>NA<TAB>NA<TAB>*** EVENT ***<TAB>Power failure.
```

| Source | Written when | Values |
|---|---|---|
| Status | `STATUS` changes or `NUMXFERS` rises (a transfer too short to sample), from the second good sample on. Detail: `UPS status <STATUS>; last transfer: <LASTXFER>` | The sample's |
| `EVENTSFILE` | A line appears in `apcupsd.events` after the monitor started, also during COMMLOST. Keeps apcupsd's own time | `NA` |

The detail is limited to 200 printable ASCII characters, so text from apcupsd cannot
add fields or lines. Lines are remembered by content, because apcupsd trims the
file and logrotate truncates it.

### Monitor decision logic (per sample)

```mermaid
flowchart TD
    A[read apcaccess status] -->|fail| B{COMMLOST already written?}
    B -->|no| C[HOLD if due, write COMMLOST, forget level]
    Z[sleep INTERVAL]
    A -->|ok| D{level logged?}
    D -->|no| E[write START]
    D -->|yes| F{outside limits now,<br/>or last logged outside?}
    F -->|yes| G[HOLD if due, write LOW / HIGH / NORMAL]
    F -->|no| H{moved more than HYSTERESIS?}
    H -->|yes| I[HOLD if due, write CHANGE]
    H -->|no| J[remember sample, write nothing]
    E --> S[event line if STATUS or NUMXFERS changed]
    G --> S
    I --> S
    J --> S
    B -->|yes| V
    C --> V[copy new apcupsd.events lines]
    S --> V
    V --> Z
```

Voltages are compared as integer tenths of a volt; digits past 0.1 V are truncated.

### Reading values from apcupsd

Both the monitor and the Status tab run **`apcaccess status`**. Here `status` is
`apcaccess`'s command name, not the status file: each call connects to apcupsd's
Network Information Server (127.0.0.1:3551) and receives the daemon's *current*
values as about 37–50 `NAME : value` lines ([`apcaccess(8)`][apcaccess]). Nothing
reads `/var/log/apcupsd.status`.

The monitor needs four of those values per sample (LINEV, BATTV, BCHARGE, LOADPCT).
Two design choices follow, both decided by measurement.

**1. One `apcaccess status` call, not one `apcaccess -p FIELD` call per value.**
On the target RHEL 9 host a full `apcaccess status` takes about **7 ms**, and
`apcaccess -p LINEV -u` (one value) about **6 ms**. Nearly all of the cost is
starting the program and connecting to apcupsd, not the size of the reply, so
asking for less data saves almost nothing. Four `-p` calls would take about 24 ms,
open four NIS connections per second instead of one (345,600 a day instead of
86,400), and read the four values at four slightly different moments instead of one
consistent snapshot.

**2. Parse with one bash `while` loop over every line, not `grep` first.**
The loop runs inside the shell at about 10 µs per line. Filtering with `grep` first
shortens the loop from ~37 lines to 5, saving ~0.3 ms, but `grep` is itself an
external program, so it adds back between ~0.3 ms (in a pipeline, where it starts
alongside `apcaccess`) and ~2 ms (as a separate step). It is never faster, and it
adds a process that can fail.

| Step, per sample | Time | Order of magnitude | Measured on |
|---|---|---|---|
| Loop body, one line | ~10 µs | 10⁻⁵ s | workspace |
| `while` loop over 5 pre-filtered lines | ~0.07 ms | 10⁻⁴ s | workspace |
| `while` loop over all 37 lines (the monitor's parse) | ~0.4–0.5 ms | 10⁻⁴ s | workspace |
| Starting a small external program (e.g. `grep`) | ~1.5–2 ms | 10⁻³ s | workspace |
| `grep` as a separate step, then loop over 5 lines | ~2.5 ms | 10⁻³ s | workspace |
| **One `apcaccess status` call** (all ~37–50 values) | **~7 ms** wall, ~6 ms CPU | 10⁻² s | RHEL 9 host |
| One `apcaccess -p LINEV -u` call (one value) | ~6 ms wall, ~5 ms CPU | 10⁻² s | RHEL 9 host |
| Four `apcaccess -p` calls (4 × 6 ms) | ~24 ms | 10⁻² s | derived from the above |
| Sample interval (`INTERVAL=1`) | 1 s | 10⁰ s | |

"Workspace" is the development VM (Intel Xeon 2.1 GHz, bash 5.2, 2000 samples per
figure). "RHEL 9 host" is `time apcaccess status` (four runs) and
`time apcaccess -p LINEV -u` (three runs) on apcupsd 3.14.14 from EPEL, each giving
the same result every time. The other figures should be in proportion on the target, but
`tools/bench-apcaccess.sh` measures all three methods there directly.

**Result:** the monitor's path (one call, then the full loop) costs about 7.5 ms per
1 s sample, under 1 % of one CPU core, and `apcaccess` is about 95 % of that. The
`grep` and per-field alternatives would only add cost. Everything is two orders of
magnitude below the 1 s interval, so the choice is about efficiency, simplicity and
snapshot consistency, not whether samples keep up.

To measure the real `apcaccess` on your UPS host (read-only, a few seconds):

```bash
tools/bench-apcaccess.sh          # 200 samples of each method
tools/bench-apcaccess.sh 1000
```

### Daily rotation

```mermaid
sequenceDiagram
    participant T as logrotate.timer (daily)
    participant L as logrotate
    participant M as monitor (log open on fd 3)
    participant F as /var/log/apcupsd.linev
    T->>L: logrotate /etc/logrotate.conf (includes our rule)
    L->>F: rename to apcupsd.linev-YYYYMMDD (the day before)
    L->>F: create new file 0640 apcmon:apclog
    L->>M: systemctl reload (SIGHUP): wakes the monitor
    M->>M: next sample read, then check: fd 3 is no longer the file at the path
    M->>M: write END through fd 3 (lands in the rotated file)
    M->>F: reopen, write START with the same timestamp, then the sample
    Note over L: delaycompress: gzip happens the next day
```

- **Rotation is detected by the monitor itself.** After every sample, before
  writing anything, it compares its open file with the file now at
  `/var/log/apcupsd.linev` (`[[ /proc/self/fd/3 -ef $LOGFILE ]]`, i.e. same device
  and inode). If they differ, it rotates at once. SIGHUP only wakes it early, so a
  missed or late SIGHUP does no harm.
- **No sample lands in the wrong file.** Previously the monitor rotated only on
  SIGHUP, so a sample taken between logrotate's rename and the signal (up to about a
  second) went into the rotated file. Now the window is the few microseconds between
  the check and the write. Even then nothing is lost: the page reads both files and
  sorts by time.
- The monitor keeps the file open, so END always lands in the rotated file. This is
  why `copytruncate` is not used: it can lose lines written between copy and truncate.
- If the log is moved and not recreated within 5 seconds (logrotate misconfigured),
  the monitor logs a warning to the journal and keeps writing to the old file.
- The system's `logrotate.timer` does the rotation, up to an hour after midnight
  (`AccuracySec=1h`), so a dated file can hold the first minutes of the next day.
  The page selects records by their own timestamps. If the run is skipped (the
  distribution's unit does not start on battery power), the next file holds two
  days. A separate midnight timer was removed: both ran `logrotate` with the same
  state file, and the system's run failed, leaving every other log unrotated.

## The Cockpit page

### Files and loading

`index.html` loads, in order: the vendored PatternFly 6 CSS, `apcupsd.css`,
Cockpit's own `../base1/cockpit.js`, `theme.js`, then `apcupsd.js` as an ES module
which imports `linev-core.js`. There is no bundler and no build step for the
JavaScript.

**Reused from the installed Cockpit:** `cockpit.js` (the bridge API) and the user's
theme setting (`shell:style`).

**Vendored and committed:** a pinned subset of `@patternfly/patternfly` CSS (base
plus the components used) and the fonts it references (Red Hat Text/Display/Mono),
in `vendor/patternfly/` with `SHA256SUMS`, `VERSION` and a licence note. Cockpit
deprecated `base1/patternfly.css` in version 221 and removed it in 273, so plugins
ship their own copy. Cockpit's own pages compile the PatternFly rules they need
into their internal stylesheets, but those are not an interface for add-ons and
change with every Cockpit update.

Committing the copy means building and installing need only `make`: `make` verifies
the checksums and copies `src/` and `vendor/patternfly/` into `dist/`. npm is used
only to *refresh* the copy (`make vendor`, which runs `tools/vendor-patternfly.mjs`)
and for the lint tools. CI's `make vendor-check` regenerates the copy from the
version pinned in `package.json` and fails on any difference. The
`vendor-patternfly` workflow regenerates it on `vendor/*` branches, so an update
never needs npm on a workstation.

### Data flow on the Line voltage tab

```mermaid
sequenceDiagram
    participant P as apcupsd.js
    participant B as cockpit-bridge (as the user)
    participant D as /var/log
    opt Live (range ends now)
        P->>B: spawn tail -F -n 0 -- /var/log/apcupsd.linev (output held)
    end
    P->>B: spawn find /var/log -maxdepth 1 -name apcupsd.linev*
    B-->>P: file names
    P->>P: pickFiles(): validate names, choose days in range
    loop each chosen file
        P->>B: spawn cat -- FILE, or gzip -dc -- FILE.gz
        B-->>P: text
    end
    P->>P: parse, sort, draw step chart + stats
    opt Live
        P->>P: LiveFeed: merge held and new tail output, drop lines already loaded
        P->>P: redraw once a second
    end
```

- **Live mode starts `tail` before reading the files**, so nothing written while
  the files are read is missed. `LiveFeed` (in `linev-core.js`) then:
  - joins lines split across chunks (a chunk can end mid-line);
  - drops lines the file read already delivered: a line older than the newest
    loaded record, or one with the same timestamp, tag and value;
  - keeps END and START that share a timestamp at rotation, since they differ by
    tag;
  - marks the series unordered if anything arrives out of time order, and the page
    sorts it before the next redraw.
- `-F` follows `/var/log/apcupsd.linev` across the daily rotation. tail may
  switch to the new file before the monitor writes END into the old one, so live
  mode can miss END lines. That has no effect on the chart, because each END repeats
  the value and timestamp of the START that follows it. The files on disk are
  complete, so reloading the page shows them.
- The chart is drawn on a `<canvas>`. Each pixel column holds the min, max, first and
  last value of the step data that falls in it, so a one-second excursion still
  shows on a 31-day chart. Parts of the line beyond the limits are redrawn in the
  danger colour.
- Colours come from PatternFly tokens (with fallbacks), so the chart follows the
  light/dark theme; it redraws when the theme class changes.
- Ranges are limited to 32 days: 31 rotated days and today. "Show up to now"
  offers today, 7 days, 30 days, or all records kept, each live.
- Reports are named `ups-report-<start>-<seconds>s.html`; **Save on server** adds
  `-2`, `-3`, ... instead of overwriting.

### Choosing a range on the chart

With From or To selected, a click on the plot fills that field. **Select range**
lets a drag fill both. Nothing is plotted until **Plot**; **Cancel** or Escape
restores the previous values.

### Power cuts and unmeasured time

| Term | Rule |
|---|---|
| Power cut | A reading below the UPS low transfer voltage (`LOTRANS`; half the nominal if unknown), or a power failure in the events |
| Unmeasured | A `START` follows anything but `END`, `STOP` or `COMMLOST`; or nothing follows an out-of-limit record for `max(10 s, 3 x INTERVAL)` |

```mermaid
flowchart LR
    OFF[first evidence power is off] --> LAST[last evidence it is off]
    LAST --> Q{monitored until<br/>power was seen again?}
    Q -->|yes| X[exact duration]
    Q -->|no| B[between: last seen off<br/>and first seen on]
```

When the host or monitor was down, the time power returned is not known, so the
page gives both bounds and never counts the whole gap as a power cut. A normal
reading within 10 s of a power failure is ignored, because apcupsd's values lag.

### HTML report

`buildExportHtml` (pure, unit-tested) makes one file from any of: the graph (a
1600-pixel PNG with a key), summary, event table, method notes and records with
chosen columns. It has no script or external links, a `default-src 'none'` CSP and
every value escaped. Records are limited to 100,000. Notes typed for power cuts
are kept only while the page is open.

### Status tab

Runs `/usr/sbin/apcaccess status` every 5 seconds while the tab is visible, shows key
fields (model, status, line voltage, load, charge, runtime, transfer points and
reason) and the full output in a collapsible block.

## Upgrades

`apcupsd-linev-migrate` runs from `make install` and the RPM `%post` scriptlet. It
looks for `apcupsd-linev` files in the places a manual install used, and acts only
on files that contain this project's name:

| Found | Action |
|---|---|
| `/etc/systemd/system/apcupsd-linev*.{service,timer}` | Stop and disable, back up; re-enable the packaged units if they were enabled. These would otherwise **override** the packaged units in `/usr/lib/systemd/system/`. |
| `/etc/tmpfiles.d/apcupsd-linev.conf`, `/usr/local/sbin/apcupsd-linev-monitor`, `/usr/local/share/doc/apcupsd-linev/` | Back up |
| `/etc/logrotate.d/apcupsd-linev` creating the log as `apcmon:apcmon` | Back up, use the packaged rule (also handles rpm's `.rpmnew` / `.rpmorig`) |
| `apcupsd-linev-rotate.{service,timer}` from an earlier version | Stop and disable the timer, back up both |
| `/etc/sysconfig/apcupsd-linev` not 0644 | Keep the values, set 0644 so the page can read the limits |
| Logs not in group `apclog` | `chgrp apclog`, mode 0640 |

Backups go to `/var/lib/apcupsd-linev/legacy-backup-<date>/`, keeping the original
paths. `--check` reports without changing anything. `make install` also replaces
`/usr/share/cockpit/apcupsd/` completely, so no files from an older page remain, and
keeps an existing `/etc/sysconfig/apcupsd-linev`.

## SELinux and file permissions

Cockpit loads a plugin's files as the **logged-in user** (through `cockpit-bridge`),
not as root. If that user cannot read a file, or SELinux labels it with an
unexpected type, the menu entry still appears but the page shows **NOT FOUND**.

| Path | Mode | Expected type (targeted policy) |
|---|---|---|
| `/usr/share/cockpit/apcupsd/` and everything in it | dirs 0755, files 0644 | `usr_t` |
| `/usr/share/metainfo/org.cockpit_project.apcupsd.metainfo.xml` | 0644 | `usr_t` |
| `/usr/libexec/apcupsd-linev-monitor` | 0755 | `bin_t` |
| `/usr/lib/systemd/system/apcupsd-linev*` | 0644 | `systemd_unit_file_t` |
| `/etc/sysconfig/apcupsd-linev`, `/etc/logrotate.d/apcupsd-linev` | 0644 | `etc_t` |
| `/var/log/apcupsd.linev*` | 0640 apcmon:apclog | `var_log_t` (apcupsd's own `apcupsd.events` is `apcupsd_log_t`) |

How the labels are kept right:

- **RPM install:** rpm sets modes and SELinux labels from policy itself.
- **`make install`:** sets every mode explicitly, whatever the umask (CIS sets
  `027`, which a plain `cp` would turn into unreadable `0640` files). On a live
  system with SELinux enabled it then runs `restorecon -RF` on everything it
  installed. Files moved with `mv` from a home directory or `/tmp` keep their old
  label (for example `user_home_t`); `restorecon` fixes that too.
- **The log file:** created by `systemd-tmpfiles` and recreated by `logrotate`
  at rotation; both label new files according to policy.
- **Processes:** the monitor runs as `unconfined_service_t` (a `bin_t` program
  started by systemd with no dedicated policy). The page's commands run in the
  Cockpit user's domain; for unconfined users that is `unconfined_t`.

No custom policy module is needed for unconfined users (the RHEL default). If
logins are mapped to confined SELinux users, as DISA STIG requires (`staff_u`,
`user_u`), check for denials when opening the chart (`ausearch -m avc -ts recent`):
reading `var_log_t` files from a confined user's domain may need a small policy
module.

Tests: CI installs into a scratch root under `umask 077` and fails on any wrong
mode (`make install-check`). The integration test checks on a real Cockpit VM
that `restorecon -Rnv` would change nothing and that the page files are `usr_t`;
Cockpit's test framework also fails a test on any SELinux denial in the journal.

## Security

| Control | How |
|---|---|
| Least privilege (AC-6) | Monitor runs as non-login `apcmon` with no capabilities; the page runs as the logged-in user and needs only membership of `apclog` to read logs. No administrative access is needed. |
| Command injection (OWASP A03, CWE-78) | Every command uses `cockpit.spawn()` with a fixed argument array and no shell. The only variable arguments are file names that must match `^apcupsd\.linev(-\d{8})?(\.gz)?$` or `^apcupsd\.events(-\d{8})?(\.gz)?$`, passed after `--`. |
| Cross-site scripting (CWE-79) | All system text is written with `textContent`; no `innerHTML`. The HTML report escapes every value and accepts only a PNG data URI as its image. |
| Log injection (CWE-117) | Event detail from apcupsd is reduced to printable ASCII before it is logged; the page accepts nothing else. |
| Content security policy (OWASP A05) | The manifest sets no policy, so Cockpit's strict default applies (no inline script). `test/check-manifest-csp` and Cockpit's static-code fail on `unsafe-*`. |
| Input validation | Log lines must match a strict pattern; anything else is counted as skipped. Monitor settings and UPS values are regex-validated. |
| Service sandboxing (CIS / STIG) | `ProtectSystem=strict`, `NoNewPrivileges`, empty capability set, `IPAddressAllow=localhost`, `@system-service` syscall filter, `MemoryDenyWriteExecute`, and more (see `systemd-analyze security apcupsd-linev.service`). Rotation runs in the distribution's own `logrotate.service`. |
| Saved reports (OWASP A01) | **Save on server** creates the file with mode 0600 and never overwrites one. |
| Report integrity (A09) | The report says so when a UPS event file could not be read, and states which power-cut threshold was used. |
| Supply chain | No runtime npm code, and no npm at build or install time. PatternFly CSS is pinned to one version, committed with SHA-256 sums (checked on every build, and against a fresh regeneration in CI), and shipped with its licence. Development tools are installed with `npm ci` from the committed `package-lock.json`; GitHub Actions are referenced by commit SHA. |
| Audit and availability (AU-9) | Logs are 0640, rotated daily, kept 31 days, and only `apcmon` can write them. |

## Testing

| Test | Command | Covers |
|---|---|---|
| Cockpit static checks | `make codecheck` | Cockpit's `test/common/static-code` (as in the Starter Kit): eslint, stylelint, ruff, JSON, unsafe CSP, SPDX headers, translatable strings; plus the manifest CSP check |
| | | ESLint 10 with `eslint.config.js`: the Starter Kit rules plus the core of `standard` via `@stylistic`. Cockpit itself still uses ESLint 8 with `eslint-config-standard`, which does not support ESLint 9 or 10; this project moved on because ESLint 8 has been end-of-life since 2024-10-05. |
| Unit tests | `make unit-check` | `linev-core.js`: parsing, gaps, envelope, stats, file choice, ticks (Node's built-in test runner) |
| Monitor tests | `make linev-check` | Monitor against a mock UPS: UPS events (status and events file), tags, limits, comms loss, rotation with and without SIGHUP, repeated renames at random moments (no record in the wrong file, none lost), hysteresis, bad settings |
| Live mode end-to-end | `make linev-check` | Real monitor, real `tail -F`, several rotations, output fed through `LiveFeed` in random-sized pieces: the live series must equal the files, END lines excepted |
| Migration | `make linev-check` | `apcupsd-linev-migrate` against a scratch root with leftover files: `--check` changes nothing, files are backed up, a second run is a no-op, unrelated files are untouched |
| ShellCheck | `make shellcheck` | Monitor and test scripts |
| Vendored PatternFly | `make vendor-check` | Committed `vendor/patternfly/` equals a fresh copy of the pinned version; every build also checks `SHA256SUMS` |
| Install modes | `make install-check` | Install under `umask 077`; every page file 0644, dirs 0755 (prevents "NOT FOUND") |
| Integration | `make check` | `test/check-application` on a Cockpit test VM (Cockpit testlib), as in the Starter Kit; includes SELinux label and mode checks |

GitHub Actions runs everything except `make check` on every push and pull request,
and fails if eslint or stylelint were skipped.

## Limitations

- The real sample period is `INTERVAL` plus the time for one `apcaccess` call and the
  parse: about 1.008 s on the target host (see "Reading values from apcupsd").
- apcaccess reports apcupsd's cached values; polling faster than apcupsd refreshes
  adds nothing. On the development host (Back-UPS BE1050G2, USB) `LINEV` changes on a
  cycle of about 10.5 s (94 % of 76,500 changes were a multiple of 10-11 s apart), so
  shorter dips can be missed and durations are accurate only to about 10 s.
- If the monitor is killed without writing STOP (for example `kill -9`), the chart
  holds the last value until the next record. The page shows the monitor's systemd
  state next to the chart title so this is visible.
- Group membership changes need the user to log out of Cockpit and back in.
- Cockpit caches add-ons installed in system directories, so after changing installed
  files log out of Cockpit and back in ([Cockpit Packages][cockpit-pkgs]). For
  development, `make devel-install` links into `~/.local/share/cockpit`, which is not
  cached.

## References

- apcupsd manual pages (3.14.14): [`apcupsd.conf(5)`][conf], [`apcaccess(8)`][apcaccess],
  [`apccontrol(8)`][apccontrol]; project site <http://www.apcupsd.org/>
- Cockpit guide: [Cockpit Packages][cockpit-pkgs] (package directories, manifest,
  caching); [Cockpit Starter Kit](https://github.com/cockpit-project/starter-kit)
  (project layout and tests)
- PatternFly: [dark theme handbook](https://www.patternfly.org/developer-resources/dark-theme-handbook)
- Fedora EPEL: [Getting started](https://docs.fedoraproject.org/en-US/epel/getting-started/)

[conf]: https://man.archlinux.org/man/apcupsd.conf.5.en
[apcaccess]: https://manpages.debian.org/trixie/apcupsd/apcaccess.8.en.html
[apccontrol]: https://man.archlinux.org/man/apccontrol.8.en
[cockpit-pkgs]: https://cockpit-project.org/guide/latest/packages
