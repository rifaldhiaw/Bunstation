# Bunstation dashboard design

The dashboard is the signal box for a small deployment station: apps sit
on platforms (staging and production), each deploy is an arrival or
departure, and the ports, refs and logs are the timetable.

## Who it is for and what it must do

A solo developer running several Bun apps on one VPS. The job: see what
is live on which port, deploy a commit to staging or production, read the
build log, manage deploy tokens, and recover quickly when a deploy fails.
It is used through an SSH tunnel, so it is a focused control desk, not a
marketing page.

## Direction: signal-box timetable, not a SaaS card grid

The brief is Bun-only and VPS-only, so the visual language comes from
railway signal boxes and printed timetable tickets rather than containers
or cloud dashboards.

- **Ground:** cool blue-grey board `#eaf0f0` with a faint dot grid; it
  reads like drafting paper without turning the whole page cream.
- **Structure:** a dark ink rail for the station and apps, a light working
  sheet for the app. The environment strips are the one bold element:
  rectangular tickets with a stub, a dashed perforation, a platform name
  in Barlow Condensed and a status lamp. Staging is a pale amber stub;
  production is an ink stub.
- **Quiet everywhere else:** tables, rules and small controls do the
  work. No gradient washes, no uniform rounded cards, no soft card
  shadow, no all-caps eyebrow labels, no `A · B · C` meta strings.

## Tokens

| Token            | Value     | Use                                       |
| ---------------- | --------- | ----------------------------------------- |
| `--ink`          | `#13252e` | text, borders, primary buttons            |
| `--ink-strong`   | `#0b1a21` | rail edge and primary hover               |
| `--ink-soft`     | `#4b5f69` | secondary text                            |
| `--board`        | `#eaf0f0` | page ground                               |
| `--sheet`        | `#fbfcfb` | working sheet, strips, dialogs            |
| `--rail`         | `#11232c` | rail, production stub, logs               |
| `--line`         | `#cfd9db` | soft dividers                             |
| `--line-strong`  | `#9db0b5` | controls and table header rules           |
| `--signal`       | `#e4572e` | focus ring, active app marker, brand lamp |
| `--staging-stub` | `#f2e3c3` | staging ticket stub                       |
| `--live`         | `#19735b` | live status                               |
| `--building`     | `#c2541e` | building and activating lamps             |
| `--building-ink` | `#9e4018` | building text on light                    |
| `--failed`       | `#ad342a` | failed status and errors                  |
| `--queued`       | `#4a6170` | queued status                             |
| `--danger`       | `#a8332a` | destructive actions                       |

Type:

- **Barlow Condensed** 600/700 for app names, section titles, status
  words, dialog titles and the wordmark. It is signage type, not a
  neutral body face.
- **Barlow** 400/500/600 for body, labels, buttons and hints.
- **JetBrains Mono** 400/500 for ports, refs, SHAs, tokens, release IDs
  and logs.
- Self-hosted Latin WOFF2 files in `src/fonts` (Barlow and JetBrains Mono
  are SIL Open Font License); no external font requests, so the dashboard
  works offline through an SSH tunnel.

## Layout

Desktop is a 264px rail plus a working sheet, max 1240px wide. The rail
holds the wordmark and tagline, **New app**, the app list with staging
and production release markers, **Activity**, and the station plate with
Bun and port versions. The sheet holds the app header and spec, the two
environment strips (staging deploy, promotion to production), the
staging deploy form, the Versions list with promote and rollback, the
deploys table with an expanding log, and the deploy tokens section with
a reveal ticket. **Activity** is a global newest-first deploy table; app
names open the app.

Below 900px the rail becomes a top strip: brand and **New app** in one
row, apps as a horizontal chip row, **Activity** and the station plate
in the footer. Strips, specs, deploy fields and token fields stack;
below 520px the strip stub becomes a horizontal header. Nothing relies
on hover.

## Motion, focus and voice

- The only repeating motion is the lamp pulse while a deploy is building
  or queued. It stops under `prefers-reduced-motion`.
- The dialog is a native `<dialog>`: focus is trapped, Escape closes,
  the first field is focused. Buttons and inputs share the signal-orange
  focus ring.
- Copy is plain and specific: errors say what failed; empty states point
  to the next action; buttons name the action they perform.
- The token reveal is the one warm ticket (`#f4f0df`) on the page, and
  it is shown once, with the copy button focused.

## Why not the defaults

It avoids the usual generated-dashboard kit: no cream and terracotta with
a serif display, no near-black page with an acid accent, no broadsheet
columns or numbered markers, no identical rounded cards with soft
shadows, no all-caps eyebrows or middle-dot metadata, no arrow suffixes
on buttons. The station metaphor comes from the product's name and its
actual units (apps, environments, ports, refs, releases, logs), not from
a generic admin template.
