# cockpit-apcupsd

A [Cockpit](https://cockpit-project.org/) add-on for APC UPSes managed by
[apcupsd](http://www.apcupsd.org/).

- **Status:** live UPS status (model, line voltage, load, charge, runtime, transfer
  points), refreshed every 5 seconds.
- **Line voltage:** a chart of the mains voltage over any date and time range, with
  the UK statutory limits (216.2–253.0 V, i.e. 230 V −6 % / +10 %) drawn on it,
  excursions highlighted, and a live mode that updates every second.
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

On a machine with `make`, `git` and `npm` (to fetch PatternFly):

```bash
git clone https://github.com/dxcSithLord/cockpit-apcupsd
cd cockpit-apcupsd
make                       # builds dist/ (copies PatternFly CSS)
sudo make install PREFIX=/usr   # sets modes explicitly and restores SELinux labels
sudo systemd-sysusers /usr/lib/sysusers.d/apcupsd-linev.conf
sudo systemctl daemon-reload
sudo systemctl enable --now apcupsd-linev.service apcupsd-linev-rotate.timer
```

Or build RPMs with `make rpm` (two packages: `cockpit-apcupsd` and `apcupsd-linev`).

### Give users access to the voltage logs

The logs are readable only by the `apclog` group. Add each Cockpit user who should see
the chart:

```bash
sudo usermod -aG apclog USERNAME     # then log out of Cockpit and back in
```

No administrative access in Cockpit is needed.

### Replacing the earlier hand-made "APC UPS" page

This package installs to `/usr/share/cockpit/apcupsd`, the same place as the page in
the setup guide, and replaces it. Remove the old files first:

```bash
sudo rm -r /usr/share/cockpit/apcupsd
```

If you ran the earlier version of the monitor, move it to the packaged layout:

```bash
sudo systemctl disable --now apcupsd-linev.service apcupsd-linev-rotate.timer
sudo rm /usr/local/sbin/apcupsd-linev-monitor /etc/tmpfiles.d/apcupsd-linev.conf \
        /etc/systemd/system/apcupsd-linev*.{service,timer}
sudo chgrp apclog /var/log/apcupsd.linev*     # after installing (creates apclog)
```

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
| `LINEV_MIN` / `LINEV_MAX` | `216.2` / `253.0` | Limits, also drawn on the chart |
| `NIS_HOST` | `127.0.0.1:3551` | apcupsd NIS address |

Restart after changes: `sudo systemctl restart apcupsd-linev`.

## Development

```bash
make devel-install     # links dist/ into ~/.local/share/cockpit/apcupsd
make codecheck         # Cockpit static-code: eslint, stylelint, ruff, JSON, CSP, SPDX
make unit-check        # JavaScript unit tests (Node test runner)
make linev-check       # monitor tests against a mock UPS (~30 s)
make shellcheck
make check             # browser integration tests on a Cockpit test VM (needs KVM)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for how it works, and
[CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

GPL-3.0-or-later. `src/theme.js` is adapted from Cockpit and stays
LGPL-2.1-or-later. The vendored PatternFly CSS is MIT, and the fonts it bundles are
OFL-1.1 (a licence note is written to `dist/vendor/patternfly/`).
