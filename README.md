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
- `apcupsd` (from EPEL on RHEL) talking to the UPS, with its NIS server on
  127.0.0.1:3551 (the default). See [docs/setup-guide.md](docs/setup-guide.md).

## Install from source

On a machine with `make`, `git` and `npm` (to fetch PatternFly):

```bash
git clone https://github.com/dxcSithLord/cockpit-apcupsd
cd cockpit-apcupsd
make                       # builds dist/ (copies PatternFly CSS)
sudo make install PREFIX=/usr
sudo systemd-sysusers /usr/lib/sysusers.d/apcupsd-linev.conf
sudo restorecon -R /usr/share/cockpit/apcupsd /usr/libexec/apcupsd-linev-monitor \
     /usr/lib/systemd/system/apcupsd-linev* /etc/logrotate.d/apcupsd-linev /etc/sysconfig/apcupsd-linev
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
