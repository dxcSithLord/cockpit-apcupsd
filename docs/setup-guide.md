# Monitoring an APC Back-UPS over USB on RHEL 9 with apcupsd and Cockpit

This guide covers detecting an APC UPS over USB on RHEL 9, installing and configuring
`apcupsd` for monitoring and graceful shutdown, customising power-event alerts, and
showing UPS status and line-voltage history in Cockpit with this add-on.

## What belongs to what

Most of this guide sets up **apcupsd itself**, an independent project. This add-on
only reads from it. Each section is marked:

- **[apcupsd]**: configuring the apcupsd service. Summarised from the apcupsd
  manual pages; the source is linked in the section. The apcupsd documentation is
  authoritative if anything here differs.
- **[OS]**: RHEL/EPEL/USB steps, not specific to either project.
- **[this project]**: the Cockpit page and the apcupsd-linev monitor in this
  repository.

| Section | Scope | Source |
|---|---|---|
| 1. Check the UPS is detected | [OS] | Tested on RHEL 9 |
| 2. Install apcupsd from EPEL | [OS] | [Fedora EPEL: Getting started][epel], [apcupsd package (EPEL 9)][epel-pkg] |
| 3. Configure apcupsd | [apcupsd] | [`apcupsd.conf(5)`][conf] |
| 4. The status file | [apcupsd] | [`apcupsd.conf(5)`][conf]; behaviour checked on RHEL 9.9 |
| 5. Power-event alerts | [apcupsd] | [`apccontrol(8)`][apccontrol], [`apcupsd.conf(5)`][conf] |
| 6. Cockpit page and line-voltage history | [this project] | [README](../README.md), [ARCHITECTURE](../ARCHITECTURE.md) |
| Troubleshooting | mixed (marked per row) | as marked |

## Architecture

APC UPSes on direct USB appear as **USB HID** devices (`VID 051d:0002`), not as
`/dev/ttyUSB*` serial ports. APC PowerChute Serial Shutdown (`pcssagent`) offered no
Back-UPS or USB option when this setup was first installed (an observation, not
from APC documentation), so `apcupsd` reads the UPS through the kernel HID interface
and serves the data on its Network Information Server (NIS), TCP port 3551.

```mermaid
flowchart LR
    subgraph Hardware
        UPS[APC Back-UPS 1050VA<br/>USB ID 051d:0002]
    end
    subgraph Kernel[RHEL 9 kernel]
        HID[USB HID driver<br/>/dev/usb/hiddev* and /dev/hidraw*]
    end
    subgraph Apcupsd[apcupsd: upstream service]
        APCUPSD[apcupsd<br/>NIS 127.0.0.1:3551]
        EVENTS[/var/log/apcupsd.events<br/>power events/]
        STATUS[/var/log/apcupsd.status<br/>rewritten every STATTIME s/]
        SCRIPTS[/etc/apcupsd/onbattery, offbattery<br/>alert hooks/]
    end
    subgraph Project[this project]
        LINEV[apcupsd-linev<br/>/var/log/apcupsd.linev/]
        PAGE[Cockpit APC UPS page<br/>/usr/share/cockpit/apcupsd]
    end
    UPS -- USB --> HID --> APCUPSD
    APCUPSD --> EVENTS
    APCUPSD --> SCRIPTS
    APCUPSD --> STATUS
    APCUPSD -- apcaccess, every 1 s --> LINEV
    APCUPSD -- apcaccess, every 5 s --> PAGE
    LINEV -- history --> PAGE
```

This project never reads `apcupsd.status` or `apcupsd.events`, and never changes
apcupsd's configuration or files. It uses only `apcaccess` (the NIS client).

## 1. Check the UPS is detected [OS]

```bash
lsusb
# Bus 003 Device 006: ID 051d:0002 American Power Conversion Uninterruptible Power Supply

ls -l /dev/usb/hiddev* /dev/hidraw*
grep -l "051D" /sys/class/hidraw/hidraw*/device/uevent
```

## 2. Install apcupsd from EPEL [OS]

These are the RHEL 9 steps from the EPEL documentation ([Getting started][epel]):

```bash
sudo subscription-manager repos --enable codeready-builder-for-rhel-9-$(arch)-rpms
sudo dnf install -y https://dl.fedoraproject.org/pub/epel/epel-release-latest-9.noarch.rpm
sudo dnf install -y apcupsd
```

On cloud VMs using RHUI, enable `codeready-builder-for-rhel-9-rhui-rpms` with
`dnf config-manager` instead. EPEL packages are community maintained and not
supported by Red Hat.

## 3. Configure apcupsd [apcupsd]

All directives below are documented in [`apcupsd.conf(5)`][conf]. In
`/etc/apcupsd/apcupsd.conf`:

```ini
UPSNAME back-ups-1050

# USB HID: leave DEVICE blank for auto-detection
UPSCABLE usb
UPSTYPE usb
DEVICE

# Shut down when ANY threshold is met
BATTERYLEVEL 15
MINUTES 5
TIMEOUT 0
RETURNCHARGE 15

# Network Information Server on loopback only (needed by apcaccess,
# and therefore by this project)
NETSERVER on
NISIP 127.0.0.1
NISPORT 3551

# Status file (seconds; 0 = off). See section 4.
STATTIME 60
STATFILE /var/log/apcupsd.status
```

What the manual says about these settings:

- **`DEVICE`:** for a USB UPS, leave it blank and apcupsd finds the device itself.
- **`BATTERYLEVEL`, `MINUTES`, `TIMEOUT`:** all three can be set, and apcupsd shuts
  down when the first condition is met. `TIMEOUT 0` disables the timer, so the
  battery level and remaining runtime decide the shutdown.
- **`NISIP 127.0.0.1`:** the NIS accepts connections only from the local computer.
  The default, `0.0.0.0`, listens on all interfaces.
- **`NISPORT 3551`:** this is the IANA-assigned apcupsd port.

```bash
sudo systemctl enable --now apcupsd
apcaccess status        # see apcaccess(8)
```

`apcaccess` reads the status through the NIS, so `NETSERVER on` is required
([`apcaccess(8)`][apcaccess]).

## 4. The status file [apcupsd]

apcupsd **rewrites** `STATFILE` every `STATTIME` seconds with the full set of
`NAME : value` pairs (the same as `apcaccess status`). It does not append, so the
file stays small and **needs no log rotation**. This was checked on RHEL 9.9 with
apcupsd 3.14.14.

[`apcupsd.conf(5)`][conf] notes that the status file is being phased out, because the
NIS and `apcaccess` replace it. This project does not use it. You can keep it for
other tools or turn it off with `STATTIME 0`.

Earlier versions of this guide added a weekly `copytruncate` logrotate rule for
`apcupsd.status`. That rule is not needed. Remove it if you added it:

```bash
sudo rm -f /etc/logrotate.d/apcupsd-status
```

## 5. Customise power-event alerts [apcupsd]

The event names and script locations below come from
[`apccontrol(8)`][apccontrol]. When apcupsd detects an event it calls
`/etc/apcupsd/apccontrol`, which runs an executable with the same name as the event
from `/etc/apcupsd/` if one exists:

- `onbattery`: power has failed and the UPS is still on battery after
  `ONBATTERYDELAY` seconds ([`apcupsd.conf(5)`][conf]; default 6)
- `offbattery`: mains power has returned
- `doshutdown`: just before apcupsd shuts the system down

Example `/etc/apcupsd/onbattery` (local customisation, not from the apcupsd docs):

```bash
#!/bin/sh
SYSADMIN=root
APCUPSD_MAIL="/usr/bin/mail"
HOSTNAME=$(hostname)
MSG="$HOSTNAME Power Failure !!!"

/sbin/apcaccess status | $APCUPSD_MAIL -s "$MSG" $SYSADMIN

logger -t apcupsd-alert "CRITICAL: $HOSTNAME is running on UPS battery power."
# Optional webhook (note the escaped quotes in the JSON):
# curl -fsS -X POST -H 'Content-Type: application/json' \
#      --data "{\"text\":\"$MSG\"}" https://hooks.example.com/services/YOUR/WEBHOOK/URL

exit 0
```

```bash
sudo chmod 755 /etc/apcupsd/onbattery /etc/apcupsd/offbattery
```

## 6. Cockpit page and line-voltage history [this project]

Install this add-on as described in the [README](../README.md). It provides:

- the **APC UPS** page in Cockpit (replacing the hand-made page from earlier
  versions of this guide), and
- the **apcupsd-linev** service, which logs the line voltage once a second but only
  when it changes, to `/var/log/apcupsd.linev`.

Both need only what section 3 sets up: apcupsd running with `NETSERVER on`.

Give Cockpit users read access to the voltage logs:

```bash
sudo usermod -aG apclog USERNAME   # log out of Cockpit and back in
```

How Cockpit finds add-ons (directories, `manifest.json`, `cockpit-bridge
--packages`) is described in the Cockpit guide, [Cockpit Packages][cockpit-pkgs].

### Changes from the earlier hand-made page

- No `'unsafe-inline'` in the content security policy: scripts and styles are in
  separate files, so Cockpit's strict default policy applies.
- `apcaccess` is called by its full path, `/usr/sbin/apcaccess`.
- The page title shows the model reported by the UPS instead of a fixed name.

## Troubleshooting

| Scope | Symptom | Cause | Fix |
|---|---|---|---|
| [apcupsd] | No `/dev/ttyUSB0` | APC USB UPSes are HID devices, not serial | `UPSTYPE usb`, `UPSCABLE usb`, blank `DEVICE` ([`apcupsd.conf(5)`][conf]) |
| [OS] | `pcssagent` has no Back-UPS or USB option | Observed with PowerChute Serial Shutdown on Linux | `sudo rpm -e pcssagent` and use apcupsd |
| [apcupsd] | `apcaccess` fails; page shows "Cannot read UPS status" | apcupsd not running, or NIS off | `systemctl status apcupsd`; check `NETSERVER on` ([`apcaccess(8)`][apcaccess]) |
| [this project] | Chart says the account cannot read the logs | User not in `apclog`, or not logged in again since | `usermod -aG apclog USER`, then log out and in |
| [this project] | Chart flat with "Monitor: inactive" | apcupsd-linev stopped | `systemctl status apcupsd-linev`; `journalctl -u apcupsd-linev` |
| [this project] | Menu entry present but page **NOT FOUND** | Cockpit reads add-on files as your user: files unreadable (a strict umask gave `0640`), or the wrong SELinux label (e.g. moved with `mv` from a home directory) | `ls -lZ /usr/share/cockpit/apcupsd` (expect `-rw-r--r--` and `usr_t`); `chmod -R u=rwX,go=rX` and `restorecon -RFv` on that directory. See the README. |
| [this project] | Page shows old content after editing installed files | Cockpit caches add-ons in system directories ([Cockpit Packages][cockpit-pkgs]) | Log out of Cockpit and back in; for development use `make devel-install` (`~/.local/share/cockpit` is not cached) |

## References

- apcupsd manual pages (apcupsd 3.14.14): [`apcupsd.conf(5)`][conf],
  [`apcaccess(8)`][apcaccess], [`apccontrol(8)`][apccontrol]
- apcupsd project: <http://www.apcupsd.org/>
- Fedora EPEL: [Getting started][epel]; [apcupsd in EPEL 9][epel-pkg]
- Cockpit guide: [Cockpit Packages][cockpit-pkgs]

[conf]: https://man.archlinux.org/man/apcupsd.conf.5.en
[apcaccess]: https://manpages.debian.org/trixie/apcupsd/apcaccess.8.en.html
[apccontrol]: https://man.archlinux.org/man/apccontrol.8.en
[epel]: https://docs.fedoraproject.org/en-US/epel/getting-started/
[epel-pkg]: https://packages.fedoraproject.org/pkgs/apcupsd/apcupsd/
[cockpit-pkgs]: https://cockpit-project.org/guide/latest/packages
