"""Build a subscribable ICS feed per club from its public Polaris agenda.

Every run syncs Polaris into a per-club history file (data/<id>.json) and builds
the feed from that history:
- only the last month and the future are refreshed; older events are frozen
  and kept for good (Polaris drops them from the "upcoming" list),
- changed events (e.g. moved) are updated and get a higher SEQUENCE,
- an event that disappears is re-checked on its own; only if Polaris says
  it's gone (404 / login page) is it marked cancelled,
- feeds and site carry the last 24 months plus the future; data/ keeps everything.

Usage: python3 polaris_feed.py [--read | --publish] [clubs.toml] [out_dir] [data_dir]
--read only updates data_dir (tools/nightly.sh, every night); --publish only builds out_dir from it (GitHub Actions);
without either it does both.
"""
import copy
import datetime as dt
import html
import io
import json
import math
import os
import re
import shutil
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo

PACKAGE = json.loads(Path(__file__).with_name("package.json").read_text())  # the one place for the site's and the repository's address
USER_AGENT = f"rotaract-events (+{PACKAGE['repository']})"
MAX_PAGES = 20
DEFAULT_DURATION = dt.timedelta(hours=2)
TZ = ZoneInfo("Europe/Zurich")
# Refuse a sync that would cancel more than this share of upcoming events at once:
# that's far more likely a Polaris problem than a wave of real cancellations.
MAX_CANCEL_RATIO = 0.5
REFRESH_PAST = dt.timedelta(days=30)  # events that ended earlier are frozen: never re-fetched or re-checked
PUBLISH_PAST = dt.timedelta(days=730)  # feeds and site go back this far; data/ keeps the full history
CANCELLED = {"de": "Abgesagt", "fr": "Annulé", "it": "Annullato"}
MEMBERS_ONLY = "X-MEMBERS-ONLY:TRUE"  # marks a VEVENT built from the agenda list because the event itself needs a login
MEMBERS = {"de": "nur für Mitglieder", "fr": "réservé aux membres", "it": "solo per soci", "en": "members only"}
SITE_URL = PACKAGE["homepage"]  # share pages need absolute og:image / og:url
DEFAULT_IMAGE = SITE_URL + "screenshot-wide.png"
# the link-preview page, with {{placeholders}}: the Vite build fills the same file for the static screens (vite.config.ts)
SHARE_TEMPLATE = Path(__file__).with_name("share.template.html").read_text()
# Run-wide brake: refuse the whole run when it would cancel more than this many of all upcoming events (see global_brake)
GLOBAL_CANCEL_MIN, GLOBAL_CANCEL_RATIO = 5, 0.3
IG_API = "https://graph.facebook.com/v27.0"  # Instagram API with Facebook Login (Business Discovery)
IG_POSTS = 8
IG_MAX_BYTES = 1_500_000  # a picture bigger than this is skipped
PIC_MAX_BYTES = 12_000_000  # an event's full picture as downloaded: Polaris keeps the upload as is, often a 2-9 MB PNG
PIC_SERVE_BYTES = 1_000_000  # the copy on the site: shrunk to WebP first, else the thumbnail
PIC_SIDE = 1600  # px, the longer side of the copy on the site
IG_FIELDS = "id,media_type,media_url,thumbnail_url,permalink,caption,timestamp,children{media_type,media_url,thumbnail_url}"
PLATFORM_HOSTS = {"polaris.rotary.ch", "team.polaris.rotary.ch"}  # Polaris' own notices in the districts' lists (one "event" runs until 2099)

# Polaris ships a VTIMEZONE without DST rules, so we write a correct one ourselves.
VTIMEZONE = """BEGIN:VTIMEZONE
TZID:Europe/Zurich
BEGIN:DAYLIGHT
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
TZNAME:CEST
DTSTART:19700329T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
END:DAYLIGHT
BEGIN:STANDARD
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
TZNAME:CET
DTSTART:19701025T030000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
END:STANDARD
END:VTIMEZONE""".splitlines()


misses = 0  # requests in a row that got no answer at all. All clubs share one Polaris server, so from DOWN on it counts as down
DOWN = 3


def read(url, limit=-1):
    """One GET -> bytes. While the server is down it gets 10 s to answer instead of 30; any answer, an HTTP error too, ends that."""
    global misses
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT}), timeout=10 if misses >= DOWN else 30) as r:
            body = r.read(limit)
    except urllib.error.HTTPError:
        misses = 0
        raise
    except OSError:
        misses += 1
        raise
    misses = 0
    return body


def get(url, attempts=3):
    """GET with retries on network errors and 5xx. 4xx is raised right away, and so is a network error while the server is down:
    three patient tries for every page of every club once kept a run going for over two hours."""
    for n in range(attempts):
        try:
            return read(url).decode("utf-8")
        except urllib.error.HTTPError as e:
            if e.code < 500 or n == attempts - 1:
                raise
        except OSError:
            if n == attempts - 1 or misses >= DOWN:
                raise
        time.sleep(5 * 2**n)


def reason(e):
    """Why a source could not be read, in words: for the developer screen and the run's log."""
    if isinstance(e, urllib.error.HTTPError):
        what = "refused the request" if e.code in (401, 403, 429) else "had an internal error" if e.code >= 500 else "answered with an error"
        return f"the server {what} (HTTP {e.code})"
    if isinstance(e, urllib.error.URLError):
        return "no connection to the server (" + ("timed out" if isinstance(e.reason, TimeoutError) else str(e.reason)) + ")"
    return "the server stopped answering (timed out)" if isinstance(e, TimeoutError) else str(e) or type(e).__name__


def parse_list(page):
    """Agenda list page -> {event id: what the list shows}. The list is public even for members-only events; their own pages are not."""
    items = {}
    for block in page.split("<li>")[1:]:
        link = re.search(r'href="([^"]*/agenda/show/(\d+))"', block)
        if not link:
            continue

        def grab(pattern):
            m = re.search(pattern, block, re.S)
            return html_text(m.group(1)) if m else ""

        image = re.search(r"list-picture\"[^>]*url\(([^)]+)\)", block)
        items.setdefault(link.group(2), {
            "url": html.unescape(link.group(1)), "title": grab(r"<h2>(.*?)</h2>"), "when": grab(r"<small[^>]*>(.*?)</small>"),
            "teaser": grab(r'ct-media-description">(.*?)</p>'), "location": grab(r'fa-map-marker-alt"></i>(.*?)</span>'),
            "registration": grab(r'fa-calendar-alt"></i>(.*?)</span>'), "image": html.unescape(image.group(1)) if image else ""})
    # Event links but not one title or date read: Polaris changed its markup. Raising keeps the club's last good history
    # instead of syncing a list of blanks (members-only events would all look unreadable and get dropped).
    if "/agenda/show/" in page and not any(i["title"] or i["when"] for i in items.values()):
        raise RuntimeError("the agenda list layout seems to have changed: event links found, but no title or date could be read")
    return items


def listed_events(club, backfill=False):
    """{id: list item} of upcoming events plus this year's past ones; with backfill, every year Polaris offers."""
    url = f"{club['base_url']}/{club['lang']}/agenda?criteria%5BendsAt%5D="
    filters = ["latest", str(dt.date.today().year)]
    if backfill:
        filters += re.findall(r'<option value="(\d{4})"', get(url + "latest"))
    items = {}
    for f in dict.fromkeys(filters):
        # robots.txt disallows `limit=`, so page through instead.
        for n in range(1, MAX_PAGES + 1):
            page = get(f"{url}{f}&page={n}")
            # Only the list items, keyed by their own title link: an /agenda/show/ link in some teaser text
            # ("Anmeldung hier: .../agenda/show/202042") is often another club's event and not on this agenda.
            found = parse_list(page)
            if not found.keys() - items.keys():  # past the last page Polaris repeats it
                break
            items = found | items
    return items


def ics_esc(text):
    return re.sub(r"([\\;,])", r"\\\1", text).replace("\n", "\\n")


def stub_vevent(event_id, item, members=True):
    """VEVENT built from what the public agenda list shows: a members-only event, or (members=False) a Rotary event. None if its date can't be read."""
    low = item["when"].lower().replace(" ", " ")
    # de/fr/it write "Samstag, 20. Februar 2027", "samedi 20 février 2027"; en writes "Saturday, December 12, 2026"
    days = [dt.datetime(int(y1 or y2), MONTHS[m1 or m2], int(d1 or d2)) for d1, m1, y1, m2, d2, y2
            in re.findall(r"(\d{1,2})\.?\s+([a-zäéû]+)\s+(20\d\d)|([a-z]+)\s+(\d{1,2}),?\s+(20\d\d)", low) if (m1 or m2) in MONTHS]
    if not days:
        return None
    # Polaris writes 24h times in every language seen so far ("09:00 - Friday, ... 18:00"); am/pm is read in case a site uses it
    times = [dt.timedelta(hours=int(h) % 12 + (12 if ap == "pm" else 0) if ap else int(h), minutes=int(m))
             for h, m, ap in re.findall(r"\b(\d{1,2}):(\d{2})(?:\s*(am|pm)\b|\b)", low)]
    if times:
        start, end = days[0] + times[0], days[-1] + times[-1]
        if end <= start:  # no end time on the list
            end = start + DEFAULT_DURATION
        when = [f"DTSTART;TZID=Europe/Zurich:{start:%Y%m%dT%H%M%S}", f"DTEND;TZID=Europe/Zurich:{end:%Y%m%dT%H%M%S}"]
    else:
        when = [f"DTSTART;VALUE=DATE:{days[0]:%Y%m%d}", f"DTEND;VALUE=DATE:{days[-1] + dt.timedelta(days=1):%Y%m%d}"]

    text = [f"{name}:{ics_esc(item[key])}" for name, key in (("SUMMARY", "title"), ("DESCRIPTION", "teaser"), ("LOCATION", "location")) if item[key]]
    return [f"UID:polaris-{event_id}@rotary.ch", *text, f"URL:{item['url']}", *when, *([MEMBERS_ONLY] if members else [])]


def fetch_event(club, event_id, item=None):
    """Cleaned VEVENT lines; for a members-only event the stub from its list item; None if it is gone. Raises on transient errors."""
    time.sleep(0.5)  # be gentle with Polaris
    try:
        ics = get(f"{club['base_url']}/{club['lang']}/agenda/ical/{event_id}")
    except urllib.error.HTTPError as e:
        if e.code in (403, 404, 410):
            return None
        raise
    if "BEGIN:VEVENT" not in ics:  # login page: members-only if the agenda still lists it, otherwise deleted
        return stub_vevent(event_id, item) if item else None
    return clean_vevent(ics, event_id)


def europe_event(e):
    """One event of Rotaract Europe's events API -> (VEVENT lines, detail). Its site runs The Events Calendar, whose API this is."""
    if e["all_day"]:
        start, end = (dt.date.fromisoformat(e[k][:10]) for k in ("start_date", "end_date"))
        when = [f"DTSTART;VALUE=DATE:{start:%Y%m%d}", f"DTEND;VALUE=DATE:{end + dt.timedelta(days=1):%Y%m%d}"]
    else:
        start, end = (dt.datetime.fromisoformat(e[k]).replace(tzinfo=dt.UTC).astimezone(TZ) for k in ("utc_start_date", "utc_end_date"))
        if end <= start:
            end = start + DEFAULT_DURATION
        when = [f"DTSTART;TZID=Europe/Zurich:{start:%Y%m%dT%H%M%S}", f"DTEND;TZID=Europe/Zurich:{end:%Y%m%dT%H%M%S}"]
    venue = e.get("venue") if isinstance(e.get("venue"), dict) else {}
    fields = {"SUMMARY": html.unescape(e["title"]), "DESCRIPTION": html_text(e.get("description") or ""),
              "LOCATION": ", ".join(html.unescape(venue[k]) for k in ("venue", "city", "country") if venue.get(k))}
    image = e.get("image") if isinstance(e.get("image"), dict) else {}
    vevent = [f"UID:rotaract-europe-{e['id']}@rotaracteurope.eu", *(f"{k}:{ics_esc(v)}" for k, v in fields.items() if v), f"URL:{e['url']}", *when]
    return vevent, {"image": image.get("url", ""), "description": "", "registration": ""}


def manual_event(m):
    """An event entered by hand in clubs.toml ([[events]]: id, title, url, start, optional end/location/description/image) -> (VEVENT lines, detail)."""
    fields = {"SUMMARY": m["title"], "DESCRIPTION": m.get("description", ""), "LOCATION": m.get("location", "")}
    when = [f"DTSTART;VALUE=DATE:{m['start']:%Y%m%d}", f"DTEND;VALUE=DATE:{m.get('end', m['start']) + dt.timedelta(days=1):%Y%m%d}"]
    vevent = [f"UID:{m['id']}@rotaract-events", *(f"{k}:{ics_esc(v)}" for k, v in fields.items() if v), f"URL:{m['url']}", *when]
    return vevent, {"image": m.get("image", ""), "description": "", "registration": ""}


def international_events(manual, now):
    """{id: (VEVENT lines, detail)}: Rotaract Europe's calendar plus the hand-entered events."""
    since = (now - REFRESH_PAST - dt.timedelta(days=1)).date().isoformat()  # covers the refresh window, so nothing looks "gone"
    data = json.loads(get(f"https://rotaracteurope.eu/wp-json/tribe/events/v1/events?per_page=50&start_date={since}"))
    # ponytail: one page of 50 (there are about 5). Past that, fail and keep the last history instead of cancelling what fell off; page through then.
    if data.get("total_pages", 1) > 1:
        raise RuntimeError("Rotaract Europe lists more than 50 events: page through total_pages")
    events = {f"eu{e['id']}": europe_event(e) for e in data["events"]}
    return events | {m["id"]: manual_event(m) for m in manual}


def html_text(fragment):
    """Rough HTML -> text: paragraphs/line breaks become newlines, tags are dropped, entities decoded."""
    t = re.sub(r"</p>|</div>|</h\d>", "\n\n", re.sub(r"<br\s*/?>|</li>", "\n", fragment.replace("\r", "")))  # a bare CR would break an ICS line
    t = html.unescape(re.sub(r"<[^>]+>", "", t))
    t = re.sub(r"[ \t]*\n[ \t]*", "\n", re.sub(r"[ \t]+", " ", t))
    return re.sub(r"\n\n+", "\n\n", t).strip()


MONTHS = {m: i for i, names in enumerate([
    "januar january janvier gennaio", "februar february février febbraio", "märz march mars marzo", "april avril aprile",
    "mai may maggio", "juni june juin giugno", "juli july juillet luglio", "august août agosto",
    "september septembre settembre", "oktober october octobre ottobre", "november novembre", "dezember december décembre dicembre",
], 1) for m in names.split()}


def deadline(text):
    """ISO date-time of the registration deadline in a Polaris registration text (de/fr/it/en), or ''."""
    low = text.lower().replace("\u202f", " ")
    if num := re.search(r"\b(\d{1,2})\.(\d{1,2})\.(20\d\d)(?:\s+(\d{1,2}):(\d{2}))?", low):  # the agenda list writes 19.02.2027 13:00
        d, mo, y, h, mi = num.groups()
        try:
            return dt.datetime(int(y), int(mo), int(d), int(h or 23), int(mi or 59)).isoformat(timespec="minutes")
        except ValueError:
            return ""
    month = next((MONTHS[w] for w in re.findall(r"[a-zäéû]+", low) if w in MONTHS), None)
    year = re.search(r"\b(20\d\d)\b", low)
    day = re.search(r"\b(\d{1,2})\b\.?\s+(?=[a-zäéû]+\s+20\d\d)", low) or re.search(r"[a-z]+\s+(\d{1,2}),\s+20\d\d", low)
    if not (month and year and day):
        return ""
    hour, minute = 23, 59
    tm = re.search(r"(\d{1,2}):(\d{2})\s*(am|pm)?\b", low)
    if tm:
        hour, minute = int(tm.group(1)) % 12 + (12 if tm.group(3) == "pm" else 0) if tm.group(3) else int(tm.group(1)), int(tm.group(2))
    try:
        return dt.datetime(int(year.group(1)), month, int(day.group(1)), hour, minute).isoformat(timespec="minutes")
    except ValueError:
        return ""


def parse_detail(page):
    """Image, full description and registration info from a Polaris event page."""
    image = re.search(r'property="og:image"\s+content="([^"]+)"', page)
    desc = re.search(r'ct-block-type-primary-code">(.*?)</div>', page, re.S)
    reg = re.search(r'event-participant-container">.*?<small>(.*?)</small>', page, re.S)
    return {
        "image": html.unescape(image.group(1)) if image else "",
        "description": html_text(desc.group(1)) if desc else "",
        "registration": html_text(reg.group(1)) if reg else "",
    }


def fetch_detail(club, event_id):
    time.sleep(0.5)
    return parse_detail(get(f"{club['base_url']}/{club['lang']}/agenda/show/{event_id}"))


def parse_news(page, base_url):
    """Title, date, picture and link of each article on a Polaris news list page. Only the link is kept, never the text."""
    items = []
    for m in re.finditer(r'<a class="r-transfer-link"\s+href="([^"]+)">(.*?)</a>', page, re.S):
        href, block = html.unescape(m.group(1)), m.group(2)
        title = re.search(r"<h2>(.*?)</h2>", block, re.S)
        if not title:
            continue
        img, small = re.search(r'<img src="([^"]+)"', block), re.search(r"<small>(.*?)</small>", block, re.S)
        items.append({"url": href if href.startswith("http") else base_url + href, "title": html_text(title.group(1)),
                      "date": deadline(html_text(small.group(1)))[:10] if small else "", "image": html.unescape(img.group(1)) if img else ""})
    return items[:6]


def fetch_news(club, page="news"):
    """The club's news list, or (page="projects") its projects list: the same markup, so the same parser."""
    time.sleep(0.5)
    return parse_news(get(f"{club['base_url']}/{club['lang']}/content/{page}"), club["base_url"])


def instagram_user(url):
    """Username from a profile link (https://www.instagram.com/racluzern/ -> racluzern), or '' if it doesn't look like one."""
    name = urllib.parse.urlsplit(url).path.strip("/").split("/")[-1]
    return name if re.fullmatch(r"[A-Za-z0-9._]+", name) else ""  # it goes into the request's field expression


def parse_instagram(data):
    """Business Discovery answer -> the latest posts that have a picture: id, url (permalink), image (Instagram's URL), caption, date."""
    posts = []
    for m in data.get("business_discovery", {}).get("media", {}).get("data", []):
        src = m
        if m.get("media_type") == "CAROUSEL_ALBUM":  # the album itself usually has a media_url too, but the first child is the documented one
            src = next(iter(m.get("children", {}).get("data", [])), m)
        # a video's media_url is the video file (and Meta omits it for some reels): its picture is thumbnail_url
        image = src.get("thumbnail_url") if src.get("media_type") == "VIDEO" else src.get("media_url")
        if image and m.get("permalink") and str(m.get("id", "")).isdigit():  # the id becomes a file name
            posts.append({"id": str(m["id"]), "url": m["permalink"], "image": image,
                          "caption": " ".join((m.get("caption") or "").split())[:140], "date": (m.get("timestamp") or "")[:10]})
    return posts[:IG_POSTS]


def ig_get(url):
    """JSON from the Graph API; an API error comes back as its {"error": ...} body. The URL carries the token, so nothing raised here contains it."""
    time.sleep(0.5)
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT}), timeout=30) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            return {"error": json.loads(e.read())["error"]}
        except Exception:
            return {"error": {"code": e.code, "type": "HTTP", "message": ""}}
    except (OSError, ValueError) as e:
        raise RuntimeError(type(e).__name__) from None  # str(e) could quote the URL


def ig_download(url, path):
    """Save one picture from Instagram's CDN. False if it is not https, too big, empty or unreachable."""
    if not url.startswith("https://"):
        return False
    time.sleep(0.4)
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT}), timeout=30) as r:
            body = r.read(IG_MAX_BYTES + 1)
    except OSError:
        return False
    if not body or len(body) > IG_MAX_BYTES:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(body)
    return True


PIC_TYPES = ((b"\xff\xd8\xff", "jpg"), (b"\x89PNG\r\n", "png"), (b"RIFF", "webp"))


def shrink(body):
    """A picture as WebP, at most PIC_SIDE px on its longer side. Unchanged without Pillow (CI installs it) or if it can't be read."""
    try:
        from PIL import Image, ImageOps
        with Image.open(io.BytesIO(body)) as im:
            im = ImageOps.exif_transpose(im)
            im.thumbnail((PIC_SIDE, PIC_SIDE))
            im = im.convert("RGBA" if "A" in im.getbands() or "transparency" in im.info else "RGB")
            out = io.BytesIO()
            im.save(out, "WEBP", quality=80, method=6)
            return out.getvalue()
    except Exception:
        return body


def full_picture(url):
    """The larger copy of a Polaris picture: the list's thumbnail (.../media/cache/<filter>/[rc/<dir>/]<file>) is 435 px wide,
    the same file in the event page's cache about 940."""
    u = urllib.parse.urlsplit(url)
    name = u.path.rsplit("/", 1)[-1]
    return f"{u.scheme}://{u.netloc}/media/cache/cloudtec_block_image_full/{name}" if "/media/cache/" in u.path and name else url


def get_picture(url):
    """One picture's bytes, or None if it is not https, too big, empty or unreachable."""
    if not url.startswith("https://") or misses >= DOWN:  # the pictures are on the clubs' server too
        return None
    time.sleep(0.4)
    try:
        body = read(url, PIC_MAX_BYTES + 1)
    except OSError:
        return None
    return body if body and len(body) <= PIC_MAX_BYTES else None


def mirror_pictures(events, data, now):
    """Copies of the upcoming events' pictures for the site itself: data/pic/<id>.<ext>, which publish() names in the event as "pic". The clubs' sites
    send no CORS headers, and a story picture (a canvas) with their picture on it can't be exported. The larger copy first, shrunk
    to WebP, the thumbnail if there is none or it stays over PIC_SERVE_BYTES. The type comes from the bytes: some addresses end in a bare dot.
    A picture that can't be fetched keeps its last copy. Never worth failing the run."""
    pic, wanted = data / "pic", set()
    pic.mkdir(exist_ok=True)
    stamp = now.isoformat(timespec="minutes")
    for e in events:
        if not e["image"] or e["cancelled"] or e["end"] < stamp or not re.fullmatch(r"[\w-]+", e["id"]):
            continue
        wanted.add(e["id"])
        try:
            # the thumbnail is fetched only if the larger copy is missing or stays too big
            got = (shrink(b) for b in map(get_picture, (full_picture(e["image"]), e["image"])) if b)
            body = next((b for b in got if len(b) <= PIC_SERVE_BYTES), None)
            ext = next((x for magic, x in PIC_TYPES if body and body.startswith(magic)), None)
            if ext:
                for old in pic.glob(f"{e['id']}.*"):
                    old.unlink()
                (pic / f"{e['id']}.{ext}").write_bytes(body)
        except Exception as err:
            print(f"{e['id']} picture: {err}")
    for old in pic.iterdir():
        if old.stem not in wanted:
            old.unlink()


def fetch_instagram(clubs, out, token, user_id, fetch=ig_get, download=ig_download, report=None):
    """{club id: latest Instagram posts} for the clubs with an `instagram` link, pictures saved under out/ig/<club>/.
    report["instagram"] gets what the developer page shows: the layer's state, why it is off, and per club a post count or the error.

    Off (no request at all) unless both the token and the owner's Instagram user id are set. One Business Discovery
    request per club; a club that can't be read (personal or private account, any error) is simply left out.
    Unverified against Meta's docs, so everything is read defensively: that this works without App Review for an app
    admin's token, and that caption / children / thumbnail_url all come back inside the discovery answer.
    """
    layer = (report if report is not None else new_report())["instagram"]
    token, user_id = (token or "").strip(), (user_id or "").strip()
    if not (token and user_id):
        layer.update(state="off", note="the INSTAGRAM_TOKEN or INSTAGRAM_USER_ID secret is not set")
        return {}
    if not user_id.isdigit():
        print("::warning::Instagram: INSTAGRAM_USER_ID must be the numeric Instagram user id; pictures are off")
        layer.update(state="error", note="INSTAGRAM_USER_ID is not the numeric Instagram user id")
        return {}
    layer.update(state="on", note="")
    # ponytail: Instagram's picture URLs expire, so every run downloads the pictures again into the output dir and nothing
    # is kept in data/. If the token or Meta fails, the strip falls back to photos / event pictures; cache in data/ if that hurts.
    result = {}
    for club in clubs:
        name = instagram_user(club.get("instagram", ""))
        if not name:
            continue
        try:
            fields = f"business_discovery.username({name}){{media.limit({IG_POSTS}){{{IG_FIELDS}}}}}"
            data = fetch(f"{IG_API}/{user_id}?" + urllib.parse.urlencode({"fields": fields, "access_token": token}))
            if err := data.get("error"):
                if err.get("code") == 190:  # OAuthException: expired or revoked. No point asking for the other clubs.
                    print("::warning::Instagram: the token is expired or invalid. Renew the INSTAGRAM_TOKEN secret; pictures are off until then.")
                    layer.update(state="error", note="the token is expired or invalid: renew the INSTAGRAM_TOKEN secret")
                    break
                msg = str(err.get("message", "")).replace(token, "***")[:200]
                print(f"{club['id']} instagram: Graph error {err.get('code')} ({err.get('type')}) {msg}")
                layer["clubs"][club["id"]] = f"Graph error {err.get('code')} ({err.get('type')}) {msg}".strip()
                continue
            posts = []
            for p in parse_instagram(data):
                rel = f"ig/{club['id']}/{p['id']}.jpg"
                if download(p["image"], out / rel):
                    posts.append({"url": p["url"], "image": rel, "caption": p["caption"], "date": p["date"]})
            if posts:
                result[club["id"]] = posts
            layer["clubs"][club["id"]] = len(posts)
        except Exception as e:
            msg = str(e).replace(token, "***")[:200]
            print(f"{club['id']} instagram: {msg}")  # pictures only, never worth failing the run
            layer["clubs"][club["id"]] = msg or type(e).__name__
    return result


def unfold(ics):
    return re.sub(r"\r?\n[ \t]", "", ics).splitlines()


def fold(line):
    """RFC 5545: max 75 octets per line, continuation lines start with a space."""
    out, cur = [], b""
    for ch in line:
        b = ch.encode()
        if len(cur) + len(b) > (75 if not out else 74):
            out.append(cur.decode())
            cur = b""
        cur += b
    out.append(cur.decode())
    return "\r\n ".join(out)


def parse_value(value):
    return dt.datetime.strptime(value[:15], "%Y%m%dT%H%M%S") if "T" in value else dt.datetime.strptime(value[:8], "%Y%m%d")


def prop(ev, name):
    """Local (Europe/Zurich, naive) datetime of DTSTART/DTEND."""
    return parse_value(next(l for l in ev if re.match(name + "[;:]", l)).split(":", 1)[1])


def clean_vevent(ics, event_id):
    """Extract the VEVENT from a Polaris per-event .ics and fix its quirks."""
    lines = unfold(ics)
    ev = lines[lines.index("BEGIN:VEVENT") + 1 : lines.index("END:VEVENT")]
    # Polaris generates a random UID per request; calendars need a stable one.
    # Event IDs are global across Polaris, so this also dedupes across clubs.
    ev = [f"UID:polaris-{event_id}@rotary.ch" if l.startswith("UID:") else l for l in ev]
    # DTSTAMP changes on every request; we set our own when building the feed.
    # Polaris also emits a second DTSTART/DTEND without TZID; keep only the TZID ones.
    ev = [l for l in ev if not re.match(r"(DTSTAMP[;:]|DTSTART:|DTEND:)", l)]
    start = next(l for l in ev if l.startswith("DTSTART"))
    end = next((l for l in ev if l.startswith("DTEND")), None)
    if end is None or end.split(":", 1)[1] == start.split(":", 1)[1]:
        # No end time entered in Polaris: assume a default duration (all-day: one day).
        params, value = start.split(":", 1)
        if "T" in value:
            new_end = (parse_value(value) + DEFAULT_DURATION).strftime("%Y%m%dT%H%M%S")
        else:
            new_end = (parse_value(value) + dt.timedelta(days=1)).strftime("%Y%m%d")
        ev = [l for l in ev if not l.startswith("DTEND")]
        ev.append(params.replace("DTSTART", "DTEND") + ":" + new_end)
    return ev


def sync(history, listed, fetch, now, stamp):
    """Merge the current Polaris state into `history` (event id -> record), in place.

    listed: ids Polaris lists right now. fetch(id) -> VEVENT lines | None (gone), raises if unsure.
    Returns a list of per-event errors (those events are left as they were).
    """
    frozen = now - REFRESH_PAST

    def live(rec):  # in the refresh window: the future and the last month
        return rec["status"] == "active" and prop(rec["vevent"], "DTEND") >= frozen

    # Live events we know but Polaris no longer lists: check each one directly.
    # Older events aren't re-checked or re-fetched: history is fixed a month after an event.
    missing = [i for i, rec in history.items() if i not in listed and live(rec)]
    known_past = {i for i, rec in history.items() if prop(rec["vevent"], "DTEND") < frozen}
    fresh, errors = {}, []
    for i in dict.fromkeys([*listed, *missing]):
        if i in known_past:
            continue
        try:
            fresh[i] = fetch(i)
        except Exception as e:
            errors.append(f"{i}: {reason(e)}")

    gone = [i for i, ev in fresh.items() if ev is None and i in history and history[i]["status"] == "active"]
    # Counted twice: among all live events, and among the upcoming ones alone. A source that keeps its past events
    # (the Rotary lists) can only ever lose upcoming ones, and a month of past events must not dilute that.
    for what, pool in (("live", [i for i, r in history.items() if live(r)]),
                       ("upcoming", [i for i, r in history.items() if live(r) and prop(r["vevent"], "DTEND") >= now])):
        lost = sum(i in gone for i in pool)
        if len(pool) >= 4 and lost > MAX_CANCEL_RATIO * len(pool):
            raise RuntimeError(f"{lost} of {len(pool)} {what} events would be cancelled at once; refusing, check Polaris")

    for i, ev in fresh.items():
        rec = history.get(i)
        if ev is None:
            if rec and rec["status"] == "active":
                rec.update(status="cancelled", sequence=rec["sequence"] + 1, modified=stamp)
            continue  # unreadable and never stored: nothing to do
        if rec is None:
            history[i] = {"status": "active", "vevent": ev, "sequence": 0, "first_seen": stamp, "modified": stamp}
        elif rec["vevent"] != ev or rec["status"] != "active":
            rec.update(status="active", vevent=ev, sequence=rec["sequence"] + 1, modified=stamp)
    return errors


def build_calendar(club, history, now):
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//rotaract-events//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        f"X-WR-CALNAME:{club['name']}",
        "X-WR-TIMEZONE:Europe/Zurich",
        "REFRESH-INTERVAL;VALUE=DURATION:PT6H",
        *VTIMEZONE,
    ]
    for rec in sorted(history.values(), key=lambda r: prop(r["vevent"], "DTSTART")):
        ev = rec["vevent"]
        if not visible(rec, now):
            continue  # a cancelled event has no place in the history once its date is over
        if rec["status"] == "cancelled":
            label = CANCELLED.get(club["lang"], "Cancelled")
            ev = [f"SUMMARY:{label}: {l[8:]}" if l.startswith("SUMMARY:") else l for l in ev] + ["STATUS:CANCELLED"]
        if MEMBERS_ONLY in ev:
            label = MEMBERS.get(club["lang"], "members only")
            ev = [f"{l} ({label})" if l.startswith("SUMMARY:") else l for l in ev]
        meta = [f"DTSTAMP:{rec['modified']}", f"LAST-MODIFIED:{rec['modified']}", f"SEQUENCE:{rec['sequence']}"]
        lines += ["BEGIN:VEVENT", *ev, *meta, "END:VEVENT"]
    lines.append("END:VCALENDAR")
    return "\r\n".join(fold(l) for l in lines) + "\r\n"


SWISS_BOX = (5.9, 45.8, 10.6, 47.9)  # lon/lat corners around Switzerland and Liechtenstein: preferred, and trusted more
NO_PLACE = re.compile(r"(online|virtuell|virtual|zoom|teams|tb[adc]|tdb|folgt|noch offen|zuhause|\W*)", re.I)  # shops and bars carry these names
CLUB_REACH_KM = 100  # a venue known by its name only is believed this far from the club's city, not further
SAME_PLACE_KM = 2  # hits further apart than this are different places: which one is meant is a guess
TOO_WIDE = {"country", "state", "region", "county"}  # no place to pin, and no rival of the town with the same name
TOWNS = {"city", "town", "village", "municipality", "hamlet", "suburb", "city_district", "borough", "quarter", "neighbourhood", "postcode"}


def km(a, b):
    """rough distance between two [lat, lon] at Swiss latitudes"""
    return math.hypot((a[0] - b[0]) * 111, (a[1] - b[1]) * 76)


def geocode(query, cache):
    """[lat, lon, is it a town] of a place via Nominatim (OpenStreetMap), or None. Cached, incl. misses.

    Better no place than a wrong one. None as well when the answer is not clear: a second hit of the same kind elsewhere
    ("Restaurant Post" is in every other village). And outside SWISS_BOX only towns count: a bar in Hamburg that happens
    to share the venue's name is the usual hit there.
    ponytail: so an address abroad is pinned on its town; trust addresses abroad too once events there are common."""
    if query not in cache:
        url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
            {"q": query, "format": "jsonv2", "limit": 10, "viewbox": ",".join(map(str, SWISS_BOX))})
        try:
            results = json.loads(get(url))
        except urllib.error.HTTPError as e:
            if e.code >= 500 or e.code == 429:
                raise
            results = []  # a query Nominatim refuses: treat as not found
        finally:
            time.sleep(1)  # Nominatim's usage policy: one request per second at most
        hits = [(float(r["lat"]), float(r["lon"]), r.get("addresstype") in TOWNS, r.get("importance") or 0) for r in results
                if r.get("addresstype") not in TOO_WIDE]
        hits = [h for h in hits if h[2] or (SWISS_BOX[0] <= h[1] <= SWISS_BOX[2] and SWISS_BOX[1] <= h[0] <= SWISS_BOX[3])]
        lat, lon, town, weight = hits[0] if hits else (0, 0, False, 0)
        # a rival: elsewhere and about as well known (Opatija the town has a namesake village: no rival; venues all weigh 0)
        clear = hits and not any(w > weight - 0.1 and km((lat, lon), h) > SAME_PLACE_KM for *h, _, w in hits[1:])
        cache[query] = [round(lat, 5), round(lon, 5), town] if clear else None
    return cache[query]


def locate(location, city, cache):
    """[lat, lon] of a location text, or None when it leads nowhere or is not clear: no pin beats a wrong pin.

    A bare name: a town as it is ("Berlin"), anything else in the club's city first ("Hotel Wilder Mann" exists in many towns),
    then as it is if that is within CLUB_REACH_KM of the club's city (the only "L'Espace" on the map is a cinema in Besançon).
    An address: as it is, then without its first parts ("Blaue Ente, Seefeldstrasse 223, 8008 Zürich" -> "8008 Zürich"). Its
    last part alone counts with a postcode or as a town, otherwise in the club's city ("Seefeldstrasse 223": every town has
    one). Then its first part if that is a town ("Saanen, Ferienhaus Eggli"). The club's city itself is never the answer."""
    location = "" if NO_PLACE.fullmatch(location.strip()) else location.strip()
    parts = [p.strip() for p in re.split("[,;]", location) if p.strip()]
    near = lambda text: [(f"{text}, {city}", False)] if city else []
    if len(parts) == 1:
        tries = [(location, True), *near(location), (location, False)]  # (query, has to be a town)
        tries += [(m.group(), False)] if (m := re.search(r"\b\d{4} \S.*", location)) else []  # "Klosbachstrasse 2 (Kreuzplatz) 8032 Zürich"
    elif parts:
        last = parts[-1]
        tries = [(", ".join(parts[n:]), False) for n in range(len(parts) - 1)]
        tries += [(last, False)] if re.match(r"\d{4}", last) else [(last, True)] * (not re.search(r"\d", last)) + near(last)
        tries.append((parts[0], True))
    else:
        tries = []
    try:
        home = geocode(city, cache) if city else None
        for query, town in tries:
            if (hit := geocode(query, cache)) and (hit[2] or not town):
                if hit[2] or query != location or not home or km(hit, home) <= CLUB_REACH_KM:
                    return hit[:2]
    except Exception:
        pass  # geocoder unreachable: try again next run (misses aren't cached)
    return None


def ics_text(ev, name):
    value = next((l.split(":", 1)[1] for l in ev if re.match(name + "[;:]", l)), "")
    return re.sub(r"\\(.)", lambda m: "\n" if m.group(1) in "nN" else m.group(1), value)


def visible(rec, now):
    """Feed/site rule: the last 24 months and the future; cancelled events only until their date is over."""
    end = prop(rec["vevent"], "DTEND")
    return end >= now - PUBLISH_PAST and (rec["status"] == "active" or end >= now)


def merged_history(clubs, histories):
    """The history behind all.ics: every club's events by id. The Rotary layer stays out, so Rotaract events are never drowned."""
    return {i: rec for club in clubs if club.get("source") != "rotary" for i, rec in histories[club["id"]].items()}


def iso_utc(stamp):
    """20261217T084415Z -> 2026-12-17T08:44:15Z, which JavaScript can read. '' for anything else."""
    return re.sub(r"(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z", r"\1-\2-\3T\4:\5:\6Z", stamp) if re.fullmatch(r"\d{8}T\d{6}Z", stamp) else ""


def site_data(clubs, histories, now, cache, news=None, projects=None, instagram=None, read_at=None):
    """events.json for the search site: every visible event, merged across clubs by Polaris id.

    The Rotary layer (district pseudo-clubs and their events) sits under its own "rotary" key, so "clubs" and "events"
    never contain it and only code that asks for the layer sees it."""
    events = {}
    for club in sorted(clubs, key=lambda c: c.get("source") == "rotary"):  # Rotary districts last: a joint event stays the Rotaract club's
        rotary = club.get("source") == "rotary"
        for i, rec in histories[club["id"]].items():
            if not visible(rec, now):
                continue
            if i in events:  # joint event listed by several clubs
                if not rotary:
                    events[i]["clubs"].append(club["id"])
                continue
            ev = rec["vevent"]
            location = ics_text(ev, "LOCATION")
            detail = rec.get("detail", {})
            events[i] = {
                "id": i,
                "clubs": [club["id"]],
                "title": ics_text(ev, "SUMMARY"),
                "start": prop(ev, "DTSTART").isoformat(timespec="minutes"),
                "end": prop(ev, "DTEND").isoformat(timespec="minutes"),
                "allday": "T" not in ics_text(ev, "DTSTART"),
                "location": location,
                "coords": locate(location, club.get("city", ""), cache),
                "url": ics_text(ev, "URL"),
                "description": (detail.get("description") or ics_text(ev, "DESCRIPTION"))[:4000],
                "image": detail.get("image", ""),
                "registration": detail.get("registration", ""),
                "deadline": deadline(detail.get("registration", "")),
                "cancelled": rec["status"] == "cancelled",
                "members": MEMBERS_ONLY in ev,
                "layer": "rotary" if rotary else "",  # these go under the "rotary" key below; the site adds them when switched on in Settings
                "organiser": detail.get("organiser", ""),
            }
    by_start = sorted(events.values(), key=lambda e: e["start"])
    entries = [{"id": c["id"], "name": c["name"], "short": c.get("short", c["name"]), "url": c["base_url"],
                   "color": c.get("color", "#d41367"), "logo": c.get("logo", ""), "district": c.get("district", ""),
                   "coords": locate(c.get("city", ""), "", cache), "photos": c.get("photos", []), "news": (news or {}).get(c["id"], []),
                   "projects": (projects or {}).get(c["id"], []),
                   "instagram": (instagram or {}).get(c["id"], []),  # latest posts, see fetch_instagram(); [] while that layer is off
                   "links": {k: c[k] for k in ("instagram", "linkedin") if c.get(k)},
                   "synced": iso_utc((read_at or {}).get(c["id"], "")),  # when its agenda was last read; "" if never
                   "source": c.get("source", ""), "about": c.get("about", ""), "how": c.get("how", ""), "partners": c.get("partners", [])} for c in clubs]
    return {
        "generated": now.isoformat(timespec="minutes"),
        "clubs": [c for c in entries if c["source"] != "rotary"],
        "events": [e for e in by_start if e["layer"] != "rotary"],
        "rotary": {"clubs": [c for c in entries if c["source"] == "rotary"], "events": [e for e in by_start if e["layer"] == "rotary"]},
    }


CLUB_LINE = {"de": "Anlässe, News und wie man mitmacht", "fr": "Événements, actualités et comment nous rejoindre",
             "it": "Eventi, notizie e come unirsi", "en": "Events, news and how to join"}
UPCOMING = {"de": ("{} kommender Anlass", "{} kommende Anlässe"), "fr": ("{} événement à venir", "{} événements à venir"),
            "it": ("{} evento in programma", "{} eventi in programma"), "en": ("{} upcoming event", "{} upcoming events")}


def share_html(lang, title, desc, image, path, target):
    """A link-preview page (WhatsApp, iMessage, Slack...) at SITE_URL + path that sends a browser on to the app route `target`."""
    esc, url = html.escape, SITE_URL + path
    values = {"lang": esc(lang), "page_title": esc(title), "title": esc(title), "desc": esc(desc), "url": esc(url), "target": esc(target),
              "image": esc(urllib.parse.urljoin(SITE_URL, image or DEFAULT_IMAGE)), "target_js": json.dumps(target).replace("<", "\\u003c")}
    return re.sub(r"\{\{(\w+)\}\}", lambda m: values[m.group(1)], SHARE_TEMPLATE)


def when_text(e, lang):
    d = dt.datetime.fromisoformat(e["start"])
    if lang == "en":
        day = f"{d:%A}, {d:%B} {d.day}, {d.year}"  # %A/%B: Python's default C locale, so always English
        return day if e["allday"] else f"{day}, {d:%H:%M}"
    return d.strftime("%d.%m.%Y" if e["allday"] else "%d.%m.%Y %H:%M")


def share_page(e, club_names, lang="de"):
    """e/<id>.html: a shared event link shows title, date and picture in the lead club's language, then opens the app on it."""
    head = " · ".join(filter(None, [club_names, e["location"], MEMBERS.get(lang, MEMBERS["en"]) if e.get("members") else ""]))
    desc = f"{head}. {' '.join(e['description'].split())[:200]}".strip()
    return share_html(lang, f"{e['title']} · {when_text(e, lang)}", desc, e["image"], f"e/{e['id']}.html", f"../#/event/{e['id']}")


def club_share_page(c, events, now):
    """c/<id>.html: the club's name, about sentence (or a short line) with its number of upcoming events, and a picture."""
    lang, today = c.get("lang", "de"), now.isoformat(timespec="minutes")
    mine = [e for e in events if c["id"] in e["clubs"]]
    n = sum(not e["cancelled"] and e["end"] >= today for e in mine)
    one, many = UPCOMING.get(lang, UPCOMING["en"])
    desc = " · ".join(filter(None, [c.get("about") or CLUB_LINE.get(lang, CLUB_LINE["en"]), "" if c.get("about") else c.get("city", ""),
                                    (one if n == 1 else many).format(n)]))
    past = [e for e in mine if e["image"] and e["start"] < today]
    image = (c.get("photos") or [""])[0] or (max(past, key=lambda e: e["start"])["image"] if past else "")
    return share_html(lang, c["name"], desc, image, f"c/{c['id']}.html", f"../#/club/{c['id']}")


def global_brake(before, after, now):
    """Refusal message if the whole run would cancel more than max(5, 30%) of all upcoming events, else ''.
    The per-club brake misses a Polaris change that empties each club a little at a time; this one sees the sum."""
    pool = [(c, i) for c, h in before.items() for i in upcoming(h, now)]
    lost = sum(after.get(c, {}).get(i, {}).get("status") == "cancelled" for c, i in pool)
    if lost > max(GLOBAL_CANCEL_MIN, GLOBAL_CANCEL_RATIO * len(pool)):
        return f"this run would cancel {lost} of {len(pool)} upcoming events across all clubs; refused, nothing written to data/, check Polaris"
    return ""


def write_status(out, site, histories, failures, stamp, report=None):
    report = new_report() if report is None else report
    clubs = {}
    for cid, h in histories.items():
        clubs[cid] = {"events": len(h), "cancelled": sum(r["status"] == "cancelled" for r in h.values()),
                      "without_detail": sum("detail" not in r and r["status"] == "active" for r in h.values())}
    status = {"generated": stamp, "events": len(site["events"]), "rotary_events": len(site["rotary"]["events"]), "with_image": sum(bool(e["image"]) for e in site["events"]),
              "without_location": sum(e["coords"] is None for e in site["events"]), "clubs": clubs, "failures": failures,
              "warnings": report["warnings"], "unreadable": report["unreadable"], "notes": report["notes"], "instagram": report["instagram"],
              # for the developer page: which commit built this and where the run's log is (empty outside GitHub Actions)
              "commit": os.environ.get("GITHUB_SHA", "")[:7],
              "run": "{GITHUB_SERVER_URL}/{GITHUB_REPOSITORY}/actions/runs/{GITHUB_RUN_ID}".format(**os.environ) if os.environ.get("GITHUB_RUN_ID") else ""}
    (out / "status.json").write_text(json.dumps(status, indent=1, ensure_ascii=False) + "\n")


def sync_international(history, manual, now, stamp):
    fresh = international_events(manual, now)
    errors = sync(history, fresh, lambda i: fresh[i][0] if i in fresh else None, now, stamp)
    for i, (_, detail) in fresh.items():
        if i in history:
            history[i]["detail"] = detail
    return errors


def skip_hosts(clubs):
    """Hosts whose events the Rotary layer leaves out: Polaris' own notices and the Rotaract clubs, which have their own entries."""
    return PLATFORM_HOSTS | {urllib.parse.urlsplit(c["base_url"]).hostname for c in clubs if c.get("source") != "rotary"}


def rotary_items(items, skip):
    return {i: item for i, item in items.items() if urllib.parse.urlsplit(item["url"]).hostname not in skip}


def site_name(page):
    """Name of a Polaris site from its page title ("Einstiegsseite | Rotary Baden"), or ''."""
    title = re.search(r"<title>(.*?)</title>", page, re.S)
    return html_text(title.group(1)).split("|")[-1].strip() if title else ""


def organiser(host, names):
    """Name of the Rotary club behind a Polaris host. One request per new host, cached in `names`; the host itself if its page can't be read."""
    if host not in names:
        time.sleep(0.5)
        try:
            names[host] = site_name(get(f"https://{host}/de/", attempts=1)) or host
        except Exception:
            return host  # not cached: asked again next run
    return names[host]


def new_report():
    """What a run tells status.json besides failures: warnings, per club the list items whose date can't be read, problems of
    the side lists (news, projects) that don't fail the run, and the Instagram layer (see fetch_instagram)."""
    return {"warnings": [], "unreadable": {}, "notes": [], "instagram": {"state": "off", "note": "not run", "clubs": {}}}


def upcoming(history, now):
    return [i for i, r in history.items() if r["status"] == "active" and prop(r["vevent"], "DTEND") >= now]


def check_list(club, items, history, now, report):
    """Notes list items without a readable date. True when the list is empty although the history still has upcoming
    events: more likely a Polaris glitch than a club cancelling everything, so the caller leaves the club as it is."""
    bad = sum(stub_vevent(i, item) is None for i, item in items.items())
    if bad:
        report["unreadable"][club["id"]] = bad
        report["warnings"].append(f"{club['id']}: {bad} agenda list item(s) without a readable date (members-only ones are left out)")
    if not items and (n := len(upcoming(history, now))):
        # ponytail: a really emptied agenda is only cancelled once the list shows events again (or by hand in data/)
        report["warnings"].append(f"{club['id']}: the agenda list is empty but {n} upcoming event(s) are known; nothing cancelled this run")
        return True
    return False


def sync_rotary(club, history, now, stamp, skip, names, report=None):
    """A Rotary district: its own agenda plus the events its clubs share with other clubs, each built from its list item only."""
    report = new_report() if report is None else report
    # ponytail: list pages only (a handful of requests per district instead of one per event), so the description is the
    # list's teaser and an event without an end time on the list gets the default duration; fetch the event pages if that falls short
    items = {}
    for path in ("agenda", "agenda/other-clubs"):
        for n in range(1, MAX_PAGES + 1):
            time.sleep(0.5)
            found = parse_list(get(f"{club['base_url']}/{club['lang']}/{path}?criteria%5BendsAt%5D=latest&page={n}"))
            if not found.keys() - items.keys():  # past the last page Polaris repeats it
                break
            items = found | items
    if check_list(club, items, history, now, report):  # the raw lists: Polaris' own notices alone don't make them "not empty"
        return []
    items = rotary_items(items, skip)

    def fetch(i):
        if i in items:
            return stub_vevent(i, items[i], members=False)
        rec = history.get(i)  # the lists only show what is still ahead: an event that is over is kept, an upcoming one that left is cancelled
        # The start, not the end: an end the list doesn't show is our guess, and Polaris may drop the event as soon as it starts.
        return rec["vevent"] if rec and prop(rec["vevent"], "DTSTART") < now else None

    errors = sync(history, items, fetch, now, stamp)
    hosts = {i: urllib.parse.urlsplit(item["url"]).hostname for i, item in items.items()}
    org = {host: organiser(host, names) for host in sorted(set(hosts.values()))}  # once per host and run, also when its page can't be read
    for i, item in items.items():
        if i in history:
            history[i]["detail"] = {"image": item["image"], "description": "", "registration": item["registration"], "organiser": org[hosts[i]]}
    return errors


def event_host(vevent):
    """Host of a VEVENT's URL (Polaris: the organising club's site), or None."""
    return next((urllib.parse.urlsplit(l[4:]).hostname for l in vevent if l.startswith("URL:")), None)


def sync_polaris(club, history, now, stamp, report=None):
    report = new_report() if report is None else report
    listed = listed_events(club, backfill=not history and club.get("backfill", False))
    if check_list(club, listed, history, now, report):
        return []
    # Another site's event that is not on this list came in through a teaser link (listed_events used to read every
    # /agenda/show/ link). Its own page still exists, so the sync would keep it active forever: it leaves this history
    # instead, and is never cancelled (it is someone else's real event). Frozen history is left as it is.
    host = urllib.parse.urlsplit(club["base_url"]).hostname
    for i in [i for i, r in history.items() if i not in listed and event_host(r["vevent"]) not in (host, None)
              and prop(r["vevent"], "DTEND") >= now - REFRESH_PAST]:
        del history[i]

    def fetch(i):
        ev, rec = fetch_event(club, i, listed.get(i)), history.get(i)
        # ponytail: a members-only event that left the listings looks the same as a deleted one;
        # keep it once it has started (its end may be our default duration), cancel it while it is still upcoming
        if ev is None and rec and MEMBERS_ONLY in rec["vevent"] and prop(rec["vevent"], "DTSTART") < now:
            return rec["vevent"]
        return ev

    errors = sync(history, listed, fetch, now, stamp)
    # Event page (image, full text, registration): fetched once per event, again when the event changed.
    for i, rec in history.items():
        if rec["status"] == "active" and ("detail" not in rec or rec["modified"] == stamp):
            if MEMBERS_ONLY in rec["vevent"]:  # its page is the login form: the list item is all there is
                if listed.get(i):
                    rec["detail"] = {"image": listed[i]["image"], "description": "", "registration": listed[i]["registration"]}
                continue
            try:
                rec["detail"] = fetch_detail(club, i)
            except Exception as e:
                errors.append(f"{i} detail: {reason(e)}")  # left out; retried next run
    return errors


def load(path, default):
    return json.loads(path.read_text()) if path.exists() else default


def save(path, value):
    path.write_text(json.dumps(value, indent=1, ensure_ascii=False, sort_keys=True) + "\n")


def read_clubs(conf, data, now, stamp):
    """Reads every source into data/: the histories, the side lists, the pictures, and report.json with what went wrong."""
    clubs = conf["clubs"]
    failures, histories, before, synced, report = [], {}, {}, set(), new_report()
    news, projects = load(data / "news.json", {}), load(data / "projects.json", {})
    names = load(data / "rotary_clubs.json", {})  # Polaris host -> name of the Rotary club, for the organiser label
    read_at = load(data / "synced.json", {})  # club -> when its agenda was last read
    queue = list(clubs)  # a club that can't be reached goes to the back once: the server may answer again by then
    for n, club in enumerate(queue):
        before[club["id"]] = load(data / f"{club['id']}.json", {})
        history = copy.deepcopy(before[club["id"]])
        try:
            # "international" is not a Polaris site: Rotaract Europe's API plus the hand-entered events
            if club.get("source") == "international":
                errors = sync_international(history, conf.get("events", []), now, stamp)
            elif club.get("source") == "rotary":
                errors = sync_rotary(club, history, now, stamp, skip_hosts(clubs), names, report)
            else:
                errors = sync_polaris(club, history, now, stamp, report)
            synced.add(club["id"])
            failures += [f"{club['id']} {e}" for e in errors]
        except Exception as e:
            if isinstance(e, OSError) and n < len(clubs):
                queue.append(club)
                continue
            # Keep the last good history; the feed below is built from it.
            failures.append(f"{club['id']}: {reason(e)}")
            history = before[club["id"]]
        histories[club["id"]] = history
        if upcoming(before[club["id"]], now) and not upcoming(history, now):
            report["warnings"].append(f"{club['id']}: had upcoming events, now lists none")
        for page, lists in (("news", news), ("projects", projects)):
            try:
                if not club.get("source"):
                    lists[club["id"]] = fetch_news(club, page)
            except Exception as e:
                print(f"{club['id']} {page}: {reason(e)} (keeping the last list)")  # teasers only, not worth failing the run
                report["notes"].append(f"{club['id']} {page}: {reason(e)} (kept the last list)")

    # Nothing reached data/ yet: a run that would cancel too much overall is dropped whole, every club keeps its last history.
    if brake := global_brake(before, histories, now):
        failures.append(brake)
    else:
        for cid in synced:
            save(data / f"{cid}.json", histories[cid])
            read_at[cid] = stamp
        cache = load(data / "places.json", {})
        site = site_data(clubs, histories, now, cache)  # looks up the new places
        mirror_pictures(site["events"], data, now)
        for name, value in (("news", news), ("projects", projects), ("rotary_clubs", names), ("places", cache), ("synced", read_at)):
            save(data / f"{name}.json", value)
    del report["instagram"]  # publish() asks Instagram
    save(data / "report.json", {**report, "read": stamp, "failures": failures})
    for w in report["warnings"]:
        print(f"::warning::{w}")
    for f in failures:
        print(f"::error::{f}")


def publish(conf, out, data, now, stamp):
    """Builds the feeds and the site from data/ alone: no request to a club's site. Returns the failures of the last reading."""
    clubs = conf["clubs"]
    dist = Path(__file__).with_name("dist")  # the built web app (Vite)
    out.mkdir(exist_ok=True)
    # The app first: everything written below (events.json, status.json, feeds) wins over a same-named file in dist/.
    # Pages and pictures of earlier runs go, so an event or club that left doesn't keep a stale preview.
    for sub in ("e", "c", "pic"):
        shutil.rmtree(out / sub, ignore_errors=True)
    shutil.copytree(dist, out, dirs_exist_ok=True)
    report = new_report() | {"read": stamp, "failures": []} | load(data / "report.json", {})
    histories = {c["id"]: load(data / f"{c['id']}.json", {}) for c in clubs}
    for club in clubs:
        history = histories[club["id"]]
        (out / f"{club['id']}.ics").write_text(build_calendar(club, history, now), newline="")
        cancelled = sum(r["status"] == "cancelled" for r in history.values())
        print(f"{club['id']}: {len(history)} events in history ({cancelled} cancelled)")

    # Swiss-wide: one combined feed + the search site. Polaris ids are global, so merging dedupes joint events.
    merged = merged_history(clubs, histories)
    everyone = {"name": "Rotaract Schweiz & Liechtenstein – alle Clubs", "lang": "de"}
    (out / "all.ics").write_text(build_calendar(everyone, merged, now), newline="")
    instagram = fetch_instagram(clubs, out, os.environ.get("INSTAGRAM_TOKEN"), os.environ.get("INSTAGRAM_USER_ID"), report=report)
    site = site_data(clubs, histories, now, load(data / "places.json", {}), load(data / "news.json", {}), load(data / "projects.json", {}),
                     instagram, load(data / "synced.json", {}))
    # the age of the events, not of this build: the app says so when no reading came in
    read = dt.datetime.strptime(report["read"], "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.UTC)
    site["generated"] = read.astimezone(TZ).replace(tzinfo=None).isoformat(timespec="minutes")
    if (data / "pic").is_dir():
        shutil.copytree(data / "pic", out / "pic")
        pics = {p.stem: f"pic/{p.name}" for p in (data / "pic").iterdir()}
        for e in site["events"]:
            if e["id"] in pics:
                e["pic"] = pics[e["id"]]
    (out / "events.json").write_text(json.dumps(site, ensure_ascii=False, separators=(",", ":")))
    if not any(not e["cancelled"] and e["end"] >= now.isoformat(timespec="minutes") for e in site["events"]):
        report["warnings"].append("the site would publish no upcoming events at all")
        print("::warning::" + report["warnings"][-1])
    by_id = {c["id"]: c for c in clubs}
    for sub in ("e", "c"):
        (out / sub).mkdir(exist_ok=True)
    for e in site["events"] + site["rotary"]["events"]:
        lead = by_id.get(e["clubs"][0], {})  # international events: "en"; Rotary events: their district's lang
        names_text = " & ".join(by_id[c]["name"] if c in by_id else c for c in e["clubs"])
        (out / "e" / f"{e['id']}.html").write_text(share_page(e, names_text, lead.get("lang", "de")))
    for c in clubs:
        if c.get("source") != "rotary":
            (out / "c" / f"{c['id']}.html").write_text(club_share_page(c, site["events"], now))
    write_status(out, site, histories, report["failures"], report["read"], report)
    print(f"site: {len(site['events'])} events (+ {len(site['rotary']['events'])} Rotary), {sum(e['coords'] is None for e in site['events'])} without location")
    return report["failures"]


def main():
    modes = {a for a in sys.argv[1:] if a.startswith("--")}
    if modes - {"--read", "--publish"}:
        sys.exit(__doc__)
    args = [a for a in sys.argv[1:] if a not in modes] + [None] * 3
    config, out, data = Path(args[0] or "clubs.toml"), Path(args[1] or "public"), Path(args[2] or "data")
    if modes != {"--read"} and not (Path(__file__).with_name("dist") / "index.html").is_file():
        sys.exit("dist/ has no built web app: run \"npm ci && npm run build\" first")
    data.mkdir(exist_ok=True)
    now = dt.datetime.now(TZ).replace(tzinfo=None)
    stamp = dt.datetime.now(dt.UTC).strftime("%Y%m%dT%H%M%SZ")
    conf = tomllib.loads(config.read_text())
    if modes != {"--publish"}:
        read_clubs(conf, data, now, stamp)
    if modes == {"--read"}:
        return
    failures = publish(conf, out, data, now, stamp)
    sys.exit(1 if failures and not modes else 0)


if __name__ == "__main__":
    main()
