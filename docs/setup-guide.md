# Monitoring an APC Back-UPS over USB on RHEL 9 with apcupsd and Cockpit

This guide covers detecting an APC UPS over USB on RHEL 9, configuring `apcupsd`
for monitoring and graceful shutdown, customising power-event alerts, and showing
UPS status and line-voltage history in Cockpit with this add-on.

## Architecture

APC UPSes on direct USB appear as **USB HID** devices (`VID 051d:0002`), not as
`/dev/ttyUSB*` serial ports. APC PowerChute Serial Shutdown (`pcssagent`) does not
support Back-UPS models on Linux, so `apcupsd` reads the UPS through the kernel HID
interface and serves the data locally on TCP port 3551.

```mermaid
flowchart LR
    subgraph Hardware
        UPS[APC Back-UPS 1050VA<br/>USB ID 051d:0002]
    end
    subgraph Kernel[RHEL 9 kernel]
        HID[USB HID driver<br/>/dev/usb/hiddev* and /dev/hidraw*]
    end
    subgraph Services[Services and logs]
        APCUPSD[apcupsd<br/>NIS 127.0.0.1:3551]
        EVENTS[/var/log/apcupsd.events<br/>power events/]
        STATUS[/var/log/apcupsd.status<br/>periodic snapshot/]
        SCRIPTS[/etc/apcupsd/onbattery, offbattery<br/>alert hooks/]
        LINEV[apcupsd-linev<br/>/var/log/apcupsd.linev/]
    end
    subgraph WebUI[Cockpit, port 9090]
        PAGE[APC UPS page<br/>/usr/share/cockpit/apcupsd]
    end
    UPS -- USB --> HID --> APCUPSD
    APCUPSD --> EVENTS
    APCUPSD --> SCRIPTS
    APCUPSD -- every STATTIME s --> STATUS
    APCUPSD -- every 1 s --> LINEV
    APCUPSD -- status --> PAGE
    LINEV -- history --> PAGE
```

## 1. Check the UPS is detected

```bash
lsusb
# Bus 003 Device 006: ID 051d:0002 American Power Conversion Uninterruptible Power Supply

ls -l /dev/usb/hiddev* /dev/hidraw*
grep -l "051D" /sys/class/hidraw/hidraw*/device/uevent
```

## 2. Install apcupsd from EPEL

```bash
sudo subscription-manager repos --enable codeready-builder-for-rhel-9-$(arch)-rpms
sudo dnf install -y https://dl.fedoraproject.org/pub/epel/epel-release-latest-9.noarch.rpm
sudo dnf install -y apcupsd
```

On cloud VMs using RHUI, enable `codeready-builder-for-rhel-9-rhui-rpms` with
`dnf config-manager` instead.

## 3. Configure apcupsd

In `/etc/apcupsd/apcupsd.conf`:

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

# Keep the network information server on loopback only
NETSERVER on
NISIP 127.0.0.1
NISPORT 3551

# Periodic status snapshot (seconds; 0 = off)
STATTIME 60
STATFILE /var/log/apcupsd.status
```

```bash
sudo systemctl enable --now apcupsd
apcaccess status
```

## 4. Rotate the status snapshot

Check whether your apcupsd appends to `/var/log/apcupsd.status` or rewrites it:

```bash
wc -l /var/log/apcupsd.status; sleep 65; wc -l /var/log/apcupsd.status
```

If the line count grows, rotate it. `copytruncate` is used because apcupsd keeps the
file open:

```bash
sudo tee /etc/logrotate.d/apcupsd-status <<'EOF'
/var/log/apcupsd.status {
    weekly
    rotate 8
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
}
EOF
sudo logrotate -d /etc/logrotate.d/apcupsd-status
```

For voltage history, use apcupsd-linev (section 6) rather than this file.

## 5. Customise power-event alerts

`apcupsd` runs scripts in `/etc/apcupsd/` through `/etc/apcupsd/apccontrol`:

- `onbattery`: after `ONBATTERYDELAY` seconds (default 6) when mains power fails
- `offbattery`: when mains power returns
- `doshutdown`: just before apcupsd shuts the system down

Example `/etc/apcupsd/onbattery`:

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

## 6. Cockpit page and line-voltage history

Install this add-on as described in the [README](../README.md). It provides:

- the **APC UPS** page in Cockpit (replacing the hand-made page from earlier
  versions of this guide), and
- the **apcupsd-linev** service, which logs the line voltage once a second but only
  when it changes, to `/var/log/apcupsd.linev`.

Then give Cockpit users read access to the logs:

```bash
sudo usermod -aG apclog USERNAME   # log out of Cockpit and back in
```

### Changes from the earlier hand-made page

- No `'unsafe-inline'` in the content security policy: scripts and styles are in
  separate files, so Cockpit's strict default policy applies.
- `apcaccess` is called by its full path, `/usr/sbin/apcaccess`.
- The page title shows the model reported by the UPS instead of a fixed name.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No `/dev/ttyUSB0` | APC UPS uses USB HID, not serial | `UPSTYPE usb`, `UPSCABLE usb`, blank `DEVICE` |
| `pcssagent` has no Back-UPS or USB option | PowerChute Serial Shutdown does not support Back-UPS on Linux | `sudo rpm -e pcssagent` and use apcupsd |
| Page shows "Cannot read UPS status" | apcupsd not running, or NIS off | `systemctl status apcupsd`; check `NETSERVER on` |
| Chart says the account cannot read the logs | User not in `apclog`, or not logged in again since | `usermod -aG apclog USER`, then log out and in |
| Chart flat with "Monitor: inactive" | apcupsd-linev stopped | `systemctl status apcupsd-linev`; `journalctl -u apcupsd-linev` |
| Menu entry present but page **NOT FOUND** | Cockpit reads plugin files as your user: files unreadable (strict umask gave `0640`), or wrong SELinux label (e.g. moved with `mv` from a home directory) | `ls -lZ /usr/share/cockpit/apcupsd` (expect `-rw-r--r--` and `usr_t`); `chmod -R u=rwX,go=rX` and `restorecon -RFv` on that directory; reload the browser. See the README. |
