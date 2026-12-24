# How events are tracked

Each night a reading syncs Polaris into `data/<club-id>.json`, and the feeds and the site are built from those files. The history lives on the `data` branch, so `main` only has real changes.

## The nightly reading

The reading runs on a Mac, not on GitHub: since December 2026 Polaris often gives GitHub's machines no answer at all, while it answers a home connection. `tools/nightly.sh` pulls both branches, runs `polaris_feed.py --read` (updates `data/` only), pushes `data` and starts the workflow, which runs `polaris_feed.py --publish` (builds the site from `data/` alone). The event pictures are on Polaris too, so the reading keeps copies in `data/pic/`.

launchd starts it at 03:20, or when the Mac wakes up; a Mac that is off skips the night. It works in a clone of its own, outside Documents, which macOS keeps launchd jobs out of. Set up once:

```bash
cd ~/"Library/Application Support"
git clone git@github.com:Neyxo/rotaract-events.git && cd rotaract-events
git worktree add data data
python3 -m venv .venv && .venv/bin/pip install pillow
cp tools/rotaract-events.nightly.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/rotaract-events.nightly.plist
```

Read now, for example after a change in `clubs.toml`: `launchctl kickstart gui/$(id -u)/rotaract-events.nightly`. The log is `~/Library/Logs/rotaract-events.log`. Stop it for good: `launchctl bootout gui/$(id -u)/rotaract-events.nightly` and delete the plist. It needs `gh` signed in and an SSH key that can push.

## Rules of a run

- **Only the last month and the future are refreshed.** Older events are frozen: kept, never re-downloaded.
- **Changed events** are updated and calendars pick up the change (higher `SEQUENCE`).
- **An event that disappears from Polaris** is checked on its own first. Only when Polaris confirms it is gone is it marked cancelled; it shows as cancelled until its date has passed, then it is dropped. If it reappears it is active again.
- **Safety brake**: a run that would cancel more than half of a club's live events is refused. The club keeps its last good state.
- **Global brake**: a run that would cancel more than 30% (at least 5) of all upcoming events across all clubs is dropped whole: nothing is written to `data/`, every club keeps its last history. It catches a Polaris change that empties each club a little at a time.
- **Empty list**: an agenda list with no events while the club still has upcoming ones is taken for a Polaris glitch. Nothing is cancelled that run, and a warning is noted.
- **Layout check**: a list page with event links but not one readable title or date means Polaris changed its markup. The club fails and keeps its last good state instead of syncing blanks.
- **Only real list items count.** An event is the club's when its own list item links to it. A link to an event in some teaser text ("Anmeldung hier: …") is often another club's event and is ignored. Another site's event that came in that way earlier (the event's Polaris address is on a different site, and it is no longer listed) is removed from the club's history while it is in the refresh window, never cancelled: it is still someone else's real event.
- **Polaris unreachable**: a club that gives no answer is asked once more after the others. If that fails too it keeps its last good state, the others still update, and the run is marked failed. All clubs share one Polaris server: after three requests in a row without an answer, each further one gets a single try of 10 seconds until the server answers again, and pictures are skipped.
- **Last reading**: `data/synced.json` holds when each club's agenda was last read; `events.json` passes it on as `synced`. From 30 hours the app says the events may be out of date, naming the clubs when it is three or fewer.
- **Joint events** listed by several clubs appear once (Polaris event ids are global).
- **List dates** are read in all four languages: day before month (de, fr, it: "Samstag, 20. Februar 2027") and English month before day ("Saturday, December 12, 2026"). A list item whose date can't be read is left out (it only matters for members-only events) and counted.
- **Event pages** are fetched once per event and again when the event changes, so a run stays at a few hundred requests.
- **News and projects**: each club's list pages are read once per run (title, date, picture link, link; never the article). If a page fails, the last list stays.

## status.json

Each reading leaves `data/report.json`, and publishing turns it into `status.json` next to the site: when the clubs were read, event counts per club, `failures` (the run is marked failed), `warnings` (worth a look, not a failure: an empty list, a club that had upcoming events and now lists none, a site with no upcoming events at all, unreadable list dates), `unreadable` (per club, the number of list items without a readable date), and the commit and Actions run that built it. The developer screen shows it, the failures grouped by reason. When a run got no connection or was refused, the screen also asks one club's site from the device: an answer there means Polaris is up and only the nightly reading can't get through. Instagram problems are warnings there and never fail a run.

History starts with the current year; clubs with `backfill = true` import every past year on their first run. Feeds and the site carry the last 24 months plus the future.

## Why scraping

Polaris has no events API. The public agenda pages and the per-event calendar files are the only source, so the sync reads those, politely and rarely.

## Locations

For the map and the radius search, places are looked up with Nominatim, OpenStreetMap's free geocoder, at one request per second. The rule is that no place beats a wrong place: an event that cannot be placed with confidence has no coordinates, so it has no dot on the map and is counted as "without a place" in the radius search.

- A bare name is taken as it is when it is a town. Otherwise it is looked for in the club's city, then anywhere within 100 km of it.
- An address is tried as it is, then without its first parts. A last part without a postcode has to be a town, or is looked for in the club's city. Then the first part counts if it is a town.
- An answer with a second hit elsewhere that is about as well known is not clear and is dropped ("Restaurant Post").
- Places in and around Switzerland are preferred; further away only towns are taken, so an address abroad lands on its town.
- Placeholders such as "Online" or "tbd" and whole countries or cantons are never a place. The club's city is never used in place of the event's own.

Results are cached in `data/places.json` as `[lat, lon, is it a town]`; edit an entry there to fix a wrong place.
