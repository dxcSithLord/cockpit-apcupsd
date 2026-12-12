# Requirements: range selection, power events, DNO export

Status: **APPROVED** (2026-12-12), with the approved event log format and power-cut timing rule.

For each item: failing tests first, then implementation. No new dependencies.

## R1. Set From or To from the graph
- R1.1 With From or To selected for editing, a click on the plot puts that date and time
  in the field. Nothing is plotted until **Plot** is pressed, so it can be adjusted by hand.
- R1.2 The page remembers the last selected field (the click itself moves focus) and marks it.
  With no field selected, a click does nothing.
- R1.3 To can be selected while Live is on; setting it turns Live off.
- R1.4 Typing in the inputs remains the keyboard route.

## R2. Select a range
- R2.1 A **Select range** button starts selection; a drag highlights the range and fills From and To.
- R2.2 The range can be adjusted (drag again, or edit the fields). **Plot** accepts it;
  **Cancel** or Escape restores the previous values.
- R2.3 Right-to-left drags work. The selection is clipped to the plot and is at least 10 s.
- R2.4 Ranges over 31 days show the existing error.

## R3. Power cuts and unmeasured time
- R3.1 A reading below the UPS low transfer voltage (`LOTRANS`, 180 V here) is a **power cut**;
  from there up to `LINEV_MIN` it is **below limit**. Without `LOTRANS`, use half the nominal.
- R3.2 Measured cut time is not counted in "Outside limits" or "Minimum"; it is shown separately
  and shaded, without stretching the axis to 0 V.
- R3.3 Time is **not measured** (a gap) when a START follows anything but END, STOP or COMMLOST,
  or when nothing follows an out-of-limit record for longer than the gap limit
  (`max(10 s, 3 x INTERVAL)`).
- R3.4 **When power returned is only known if monitoring was continuous.** Otherwise it was
  restored at some time between the last reading that showed it off and the first that showed it
  on. It may have been seconds or hours; report both bounds and never assume the whole gap was
  a power cut.

## R4. UPS events in the data log (backward compatible)
- R4.1 The usual 6-field records are written exactly as before. Each event adds a separate line:
  `ts, LINEV, BATTV, BCHARGE, LOADPCT, *** EVENT ***, DETAIL`. Older pages only count it as skipped.
- R4.2 Sources: (a) a change of `STATUS` or rise in `NUMXFERS`; (b) each new line of
  `apcupsd.events`. Nothing is back-filled.
- R4.3 The page also reads `/var/log/apcupsd.events*`, for events before this change.
- R4.4 Events are highlighted with a distinct colour and marker shape on the chart and export.

## R5. Export to HTML
- R5.1 A list of checkboxes selects: graph, summary, event table, method notes, records,
  and for records each column (LINEV, BATTV, BCHARGE, LOADPCT, TAG, reason).
- R5.2 One self-contained file: PNG data URI, no script or external links, CSP
  `default-src 'none'; img-src data:; style-src 'unsafe-inline'`, every value HTML-escaped.
- R5.3 Records are those in the plotted range; more than 100,000 is refused.
- R5.4 Times appear as logged, with UTC offset.
- Risk: download from inside Cockpit's frame is unverified; check on a real Cockpit first.

## R6. Report for the DNO
- R6.1 Overview graph at a fixed size, with below-limit events, power cuts, unmeasured time and
  UPS events each highlighted differently, and a key.
- R6.2 Event table: start, end (or bounds), duration (or bounds), minimum voltage, class, source,
  detail. Includes every power cut and every other recorded UPS event.
- R6.3 Method notes: UPS model and serial, limits, low transfer voltage, the measured ~10 s refresh
  of the voltage, changes-only logging, whole-volt resolution (a 216 V reading still counts as below 216.2 V),
  a UPS is not a calibrated power-quality meter, and that restore times given as bounds were
  not observed.
- R6.4 DNO logger fitted 2026-12-04 and removed 2026-12-11, power turned off both times.
  The graph runs from the first measurement after fitting (2026-12-04 15:09:54) to power off at
  removal (2026-12-11 09:03:47).
- R6.5 An outage can be given a note (e.g. "planned: DNO logger fitted"), typed at export time,
  escaped and not stored.

## Interface details (binding for tests and code; functions are in `src/linev-core.js`)

**Data lines** and `TAGS` are unchanged. `parseLine` adds `offsetMin` (`-0000` gives 0).

**Event lines** have 7 fields, the 6th literally `*** EVENT ***`. Values are numbers or `NA`.
DETAIL is 1-200 characters in the range 0x20-0x7E; otherwise the line is malformed. A 6-field
event line or a 7-field data line is malformed. `parseLine` returns
`{t, offsetMin, linev, battv, bcharge, loadpct, tag: "EVENT", detail}`.

**Sanitising** (monitor): every byte outside 0x20-0x7E becomes a space, then trim, then cut to
200 characters. An empty result writes nothing.

**Monitor.** Status events: from the second good sample after a start or recovery, a change of
trimmed `STATUS` or a numeric rise in `NUMXFERS` writes, after that sample's usual record (if any),
an event line with DETAIL `UPS status <STATUS>; last transfer: <LASTXFER>` (`Unknown` if absent)
and the sample's values. File events: `EVENTSFILE` (default `/var/log/apcupsd.events`, validated
like `LOGFILE`). Lines already there at start are never written; each later line of the form
`ts<2 spaces>message` is written once with its own timestamp, `NA` values and DETAIL = message,
also after the file is truncated or trimmed, and while comms are lost. Other lines and a missing
file are ignored. Event lines do not affect HOLD, level or rotation records. Every monitor test
must point `EVENTSFILE` at a temporary file.

**`Series`** also has arrays `battv`, `bcharge`, `loadpct`, `off`, `unmeasured`, and a separate
`events` array `[{t, offsetMin, detail, linev, battv, bcharge, loadpct}]`. Event lines never enter
`t/v/after/tag`, so they do not change the plotted level, the record count or R3.3. Events are
unique by `t` + `detail`; `sort()` orders both.

**`LiveFeed`**: an event line is added unless the same `t` + `detail` is present, even when older
than the newest sample. `added` and `skipped` count it.

**`series.markUnmeasured(limits, end)`** applies R3.3; it recomputes, so repeat calls are safe.
A record is unmeasured when (a) the next record is a START and it is not END, STOP or COMMLOST;
or (b) its value is outside `limits.min..max` and the next record, or `end` for the last one, is
more than `limits.gapMs` (default 10000) later. Then `after = NaN` and `unmeasured = true`.

**`gapMs(sysconfigText)`** -> `max(10000, 3000 * INTERVAL)`; 10000 if absent or invalid.
(`parseLimits` is unchanged.)

**`rangeStats`**: `unmeasuredMs` is all time in range, after the first record, with no value
(including COMMLOST and STOP gaps). With `limits.outage` set, values below it count only in
`outages` and `outageMs`, not in `min`, `outMs` or `excursions`. Without it, as before.

**`formatStamp(ms, offsetMin)`** -> `YYYY-MM-DD HH:MM:SS +ZZZZ`.
**`xToTime(px, {left, width, from, to})`** -> ms, or null outside; both edges are inside.
**`dragRange(x0, x1, geom)`** -> `{from, to}`, or null if started outside; the end is clipped; under
10 s is widened forwards, or backwards at the right edge.
**`outageThreshold(fields, limits)`**: `fields` is the `parseStatus` Map (`LOTRANS` like
`180.0 Volts`); fallback `limits.nominal / 2`.

**`parseEvents(text)`** -> `[{t, offsetMin, kind, message}]` for every strictly formed line.
`Power failure.` = powerfail; `Running on UPS batteries.` = onbattery;
`Power is back. UPS running on mains.` and `Mains returned. No longer on UPS batteries.` = return;
anything else = other.

**`eventTable(series, events, from, to, end, limits)`** (after `markUnmeasured`) merges `events`
with `series.events` (unique by `t` + message) and returns rows sorted by `start`:
`{class, start, end, lastSeenOff, minDurationMs, maxDurationMs, exact, min, source, reason}`.
- **cut**: off evidence is a sample below `limits.outage`, a powerfail or an onbattery event. On
  evidence is a return event at or after `lastSeenOff`, or a sample at or above the threshold that
  is after `lastSeenOff` and more than 10 s after any powerfail of this cut (apcupsd's cached
  values lag). One row runs from the first off evidence to the first on evidence. `start` = first
  off; `lastSeenOff` = last off record or event time; `end` = first on, or null. `exact` = no
  unmeasured record between `lastSeenOff` and `end`. If exact, `min/maxDurationMs` = `end - start`;
  else `minDurationMs = lastSeenOff - start`, `maxDurationMs = end - start` (null without `end`).
  `min` = lowest measured cut value or null. `source`: `"measured"`, `"events"` or `"both"`.
  Cuts are not clipped; any overlap with the range includes the whole row.
- **low / high / unmeasured**: contiguous runs clipped to the range, `exact: true`, both durations =
  length. Unmeasured time inside a cut row's `start..end` gets no row of its own.
- **event**: every other event in range (not the powerfail, onbattery or return lines used by a
  cut): `end`, durations and `min` null, `reason` = message.
- `reason` of a cut/low/high row is the message of a status event in or within 10 s of it, else null.
  `lastSeenOff` is null except on cuts.

Notes from implementation: STOP and END repeat a level, so they are neither off nor on evidence.
A cut is also not exact if monitoring stopped (STOP, COMMLOST) between `lastSeenOff` and `end`.
Unmeasured rows are only for R3.3 time; COMMLOST and STOP gaps show as UPS events and in the totals.

**`cutDurationText(row)`** -> the duration to the second (days, hours, min, s) when exact; `between A and B` when
bounded; `at least A` when `maxDurationMs` is null.

**`buildExportHtml`** takes display strings: `title`, `generated`, `period`; `summary`
`[[label, value]]`; `events` `[{start, end, duration, min, class, source, reason, note}]`; `notes`
`[string]`; `records` `[{time, linev, battv, bcharge, loadpct, tag, reason}]`; `columns` a subset of
`linev, battv, bcharge, loadpct, tag, reason` (time always shown). Sections have id
`section-graph`, `-summary`, `-events`, `-notes`, `-records`. An event row whose `class` is `cut`,
`low`, `high`, `unmeasured` or `event` gets `<tr class="ev-CLASS">` and the marker `■`,
`▼`, `▲`, `?` or `◆` before the class name; any other value gets neither. A `chartPng`
that is not `data:image/png;base64,` plus base64 characters throws `TypeError`; over 100,000
records throws `RangeError`; exactly 100,000 is allowed.

## Tests and documentation
`make unit-check` and `make linev-check` (also runnable in the local Iron Bank Node image with
`--tmpfs /tmp`). Browser behaviour goes in `test/check-application` (needs a test VM; not in CI).
Update `ARCHITECTURE.md` (with diagrams) and `README.md`. graphify is not installed.

## R7. Preset ranges and report names (added 2026-12-12)
- R7.1 "Show up to now" offers Today (since midnight), Week (7 days), Month (30 days) and All
  (from the oldest record kept). All are live. The range limit is 32 days.
- R7.2 Reports are named `ups-report-YYYYMMDDTHHMMSS-<seconds>s.html` (start as logged, length).
  Saving on the server never overwrites: it adds `-2`, `-3`, ...
- R7.3 Dip and unmeasured totals are shown to the second.
