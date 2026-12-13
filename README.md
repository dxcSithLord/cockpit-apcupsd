# cockpit-apcupsd

A [Cockpit](https://cockpit-project.org/) add-on for APC UPSes managed by
[apcupsd](http://www.apcupsd.org/).

- **Status:** live UPS status (model, line voltage, load, charge, runtime, transfer
  points), refreshed every 5 seconds.
- **Line voltage:** a chart of the mains voltage over any date and time range, with
  configurable limits drawn on it (by default the UK statutory range for 230 V:
  216.2–253.0 V, −6 % / +10 %; see [Limits for your region](#limits-for-your-region)),
  excursions highlighted, and a live mode that updates every second.
- **Power events:** power cuts, unmeasured time and UPS events marked on the chart.
  Where logging stopped during a cut, its duration is given as a range.
- **Quick ranges:** today, the last week or month, or everything kept.
- **Choose on the chart:** click to set From or To, or drag with **Select range**.
- **HTML report:** graph, summary, event table, method notes and records, in one file
  with no scripts, for example to send to a network operator. Download it, or save it
  to your home folder on the server (readable only by you). Logs are kept for
  31 days, so export (or copy the logs) before then.
- **apcupsd-linev:** a small hardened service that records the voltage **only when
  it changes**, so a day of 1-second monitoring stays small and plots as flat steps.

It is plain JavaScript using Cockpit's own `cockpit.js` and theme setting, with
PatternFly 6 CSS and fonts for the Cockpit look. There is no bundler.

## Requirements

- RHEL 9 or similar (Fedora, CentOS Stream, AlmaLinux, Rocky) with Cockpit
- `apcupsd` (from EPEL on RHEL) talking to the UPS, with its Network Information
  Server on (`NETSERVER on`, the default; port 3551). Setting up apcupsd itself is
  covered in [docs/setup-guide.md](docs/setup-guide.md), which marks each step as
  apcupsd, OS or this project and links to the apcupsd manual pages.

## Install from source

Only `make` and `git` are needed. Node.js and npm are **not** needed to build or
install: the pinned PatternFly files are committed in `vendor/patternfly/`, and
`make` checks their SHA-256 sums before using them.

```bash
git clone https://github.com/dxcSithLord/cockpit-apcupsd
cd cockpit-apcupsd
make                            # builds dist/ from src/ and vendor/patternfly/
sudo make install PREFIX=/usr   # modes, SELinux labels, accounts, upgrades (see below)
sudo systemctl daemon-reload
sudo systemctl enable --now apcupsd-linev.service
```

The log is rotated by the system's daily `logrotate.timer`, which is enabled by
default.

Or build RPMs with `make rpm` (two packages: `cockpit-apcupsd` and `apcupsd-linev`).

### Give users access to the voltage logs

The logs are readable only by the `apclog` group. Add each Cockpit user who should see
the chart:

```bash
sudo usermod -aG apclog USERNAME     # then log out of Cockpit and back in
```

No administrative access in Cockpit is needed.

### Upgrades and existing installs

Installing over an existing setup needs no manual steps. Both `make install` and
the RPM run `/usr/libexec/apcupsd-linev-migrate`, which:

- moves any `apcupsd-linev` files found in the locations used by manual installs
  (`/etc/systemd/system/`, `/etc/tmpfiles.d/`, `/usr/local/sbin/`) into
  `/var/lib/apcupsd-linev/legacy-backup-<date>/`. Unit files in
  `/etc/systemd/system/` would otherwise override the packaged ones;
- stops those services first and re-enables the packaged ones if they were enabled;
- replaces a logrotate rule that created the log without the `apclog` group;
- stops and removes the midnight rotation timer that earlier versions installed;
- keeps your `/etc/sysconfig/apcupsd-linev` values, making the file readable (0644);
- sets existing logs to group `apclog`.

It only touches files that contain this project's name, and does nothing on a
clean system. To see what it would do first:

```bash
sudo ./linev/apcupsd-linev-migrate --check          # from the source tree
sudo /usr/libexec/apcupsd-linev-migrate --check     # once installed
```

`make install` also replaces `/usr/share/cockpit/apcupsd/` completely, so no files
from an older version of the page remain.

## Troubleshooting: "NOT FOUND" on the APC UPS page

The menu entry appears but the page says NOT FOUND when Cockpit cannot read the
plugin's files as your user. Check modes and SELinux labels:

```bash
ls -lZ /usr/share/cockpit/apcupsd/      # expect -rw-r--r-- ... system_u:object_r:usr_t:s0
sudo chmod -R u=rwX,go=rX /usr/share/cockpit/apcupsd
sudo restorecon -RFv /usr/share/cockpit/apcupsd
cockpit-bridge --packages | grep apcupsd
sudo ausearch -m avc -ts recent         # any SELinux denials
```

Then reload the browser page. Common causes: files copied with a strict umask
(`0640`), or moved with `mv` from a home directory or `/tmp` (they keep a
`user_home_t` or `user_tmp_t` label). RPM installs and `make install` set both
correctly. See [ARCHITECTURE.md](ARCHITECTURE.md#selinux-and-file-permissions).

## Configuration

`/etc/sysconfig/apcupsd-linev`:

| Setting | Default | Meaning |
|---|---|---|
| `INTERVAL` | `1` | Seconds between readings |
| `HYSTERESIS` | `0` | Volts a reading must move (more than) to log a change inside the band; readings outside the limits are always logged |
| `LINEV_MIN` / `LINEV_MAX` | `216.2` / `253.0` | Limits (UK default), also drawn on the chart |
| `LINEV_NOMINAL` | `230` | Nominal voltage, drawn as a dotted line on the chart |
| `NIS_HOST` | `127.0.0.1:3551` | apcupsd NIS address |
| `EVENTSFILE` | `/var/log/apcupsd.events` | apcupsd's event file, copied into the log as UPS events |

Restart after changes: `sudo systemctl restart apcupsd-linev`.

### Limits for your region

The defaults are the **UK** statutory range. They are not universal: set the limits
that apply to your supply. The chart labels them "UK statutory default" or
"configured" so it is clear which are in use.

| Supply | `LINEV_MIN` | `LINEV_MAX` | `LINEV_NOMINAL` | Source |
|---|---|---|---|---|
| UK, 230 V −6 % / +10 % (default) | 216.2 | 253.0 | 230 | [ESQCR 2002, regulation 27](https://www.legislation.gov.uk/uksi/2002/2665/regulation/27/made) |
| 230 V ±10 % (EN 50160 style) | 207.0 | 253.0 | 230 | EN 50160 (check your national rules) |
| North America, 120 V, ANSI C84.1 Range A | 114.0 | 126.0 | 120 | [ANSI C84.1 Range A, as quoted by USDA RUS Bulletin 1724D-113](https://rd.usda.gov/sites/default/files/UEP_Bulletin_1724D-113.pdf) |

Check your network operator's published limits; these are examples, not advice for
any particular installation.

## Development

Development tasks need Node.js (22.13 or later) and npm (`make codecheck` installs
the lint tools). CI runs the checks on Node.js 22, 24 and 26.

### Updating PatternFly

`vendor/patternfly/` is generated, never edited by hand. To move to a new version:

1. Change the `@patternfly/patternfly` version in `package.json` (Dependabot opens
   these pull requests).
2. Regenerate the files: either run `make vendor` on a machine with npm, or push the
   change to a branch named `vendor/<anything>`. The `vendor-patternfly` workflow then
   runs `make vendor` and commits the result to that branch.
3. Open a pull request. CI's `make vendor-check` confirms the committed files are
   exactly what the pinned version produces.

```bash
make devel-install     # links dist/ into ~/.local/share/cockpit/apcupsd
make codecheck         # Cockpit static-code: eslint, stylelint, ruff, JSON, CSP, SPDX
make unit-check        # JavaScript unit tests (Node test runner)
make linev-check       # monitor tests against a mock UPS (~3 min)
make shellcheck
make check             # browser integration tests on a Cockpit test VM (needs KVM)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for how it works, and
[CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

GPL-3.0-or-later. `src/theme.js` is adapted from Cockpit and stays
LGPL-2.1-or-later. The vendored PatternFly CSS is MIT, and the fonts it bundles are
OFL-1.1 (licence note in `vendor/patternfly/LICENSE.txt`).
