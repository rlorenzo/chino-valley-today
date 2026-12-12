# SOURCES.md — living registry of sources, endpoints, quirks

Status date: 2026-08-17 (Phase 4 Task 4.1 sources added; original registry
2026-08-11, Phase 0 POC). Per-source deep dives live in
`reports/notes/<key>.md`; this file is the summary registry. Update this file
whenever a source changes behavior.

## Source registry

### chino-legistar — Chino City Council + commissions (Legistar)

- **Method:** Granicus Legistar Web API (`webapi.legistar.com/v1/chino/...`), public, no auth. CONFIRMED LIVE (PLAN open question 1: **yes, API enabled**).
- **Endpoints:** `events?$top=N&$orderby=EventDate desc`, `events/<id>/eventitems?AgendaNote=1&MinutesNote=1`, `eventitems/<id>/votes`, `matters`.
- **Quirks (critical, see reports/notes/chino-legistar.md):**
  - The Web API's `MatterId`/`MatterGuid` do NOT match the InSite website's `LegislationDetail.aspx` ID space. Working item permalinks must be parsed off the meeting's `MeetingDetail.aspx` HTML (keyed by MatterFile).
  - `eventitems/<id>/votes` returns a *different item's* votes (HTTP 200) for consent-calendar members — always verify `VoteEventItemId` matches before storing.
  - Agenda status "Final" does not guarantee items exist (cancelled meetings stay "Final" with 0 items; check `EventComment`).
  - Contains test/placeholder matters ("sample memo", "TEST 1").
  - `MeetingDetail.aspx` embeds fresh `__VIEWSTATE` per render → never byte-stable, expect re-hash on every fetch.
- **Votes:** published (real AYES/NOES with council member names).
- **Link-back depth:** item-level (`LegislationDetail.aspx?ID=...&GUID=...`), meeting-level fallback (`EventInSiteURL`).
- **Reliability guess:** high (stable vendor API).

### chino-legistar-drop — Chino agendas and minutes, hand-saved from Legistar

- **Method:** none. A person saves the agenda or minutes PDF from `chino.legistar.com` in a browser and drops it in `data/incoming/chino-legistar/` as `chino-<body>-<YYYY-MM-DD>-(agenda|minutes).pdf`. Fills in for `chino-legistar` when the Web API is unavailable. See the `chino-legistar-drop` skill.
- **Items:** one per numbered agenda item; `agenda_item` from agendas, `minutes_item` from minutes. Numbering restarts after the closed session, so items are keyed by position and the printed number is kept in `meta.agendaNumber`.
- **Checks:** the filename date must equal the first date in the document (its masthead); items name other meetings' dates, so "any date matches" is not enough.
- **Link-back depth:** the Legistar calendar page only.
- **Votes:** not extracted; minutes text carries the motions.

### chino-agendacenter — Chino CivicEngage Agenda Center (commissions)

- **Method:** HTML listing at `cityofchino.org/agendacenter` + agenda PDFs (`/AgendaCenter/ViewFile/Agenda/_MMDDYYYY-<id>`); PDF text via pdf-parse.
- **Finding:** effectively **dormant** — one category (Community Services Commission), one agenda PDF site-wide (Jan 2022). Planning Commission does NOT publish here (PLAN open question 2: **Planning Commission lives exclusively in Legistar**).
- **Quirks:** robots.txt disallows `/Search`; Agenda Center RSS feeds exist but return 0 items.
- **Link-back depth:** document-level PDF URL with genuine `#page=N`.
- **Reliability guess:** n/a (dormant source; keep for completeness, expect nothing).

### chino-news-rss — Chino news releases + calendar (CivicPlus)

- **Method:** CivicPlus RSS (`/RSSFeed.aspx?ModID=<n>&CID=<ids>`; catalog at `/RSS.aspx` — 20 feeds / 7 modules).
- **Quirks (see reports/notes/chino-news-rss.md):**
  - Newsflash/CivicAlerts descriptions are **teaser-only** (PLAN open question 6: full text requires fetching the detail page).
  - The NR-series press releases (NR26-xxx) have NO RSS feed; the index page links via `conta.cc` (Constant Contact) shortlinks — **permalinks are off-domain** (myemail.constantcontact.com). Real provenance caveat.
  - `RSSFeed.aspx` sends no ETag/Last-Modified and embeds volatile `<lastBuildDate>` → feed documents re-hash every run; item idempotency must come from stable external_ids.
- **Chino PD (Task 0.9):** PD content flows through city CivicAlerts ("Police Spotlights") + "Police Department" calendar category — no separate scrape needed.
- **Alert Center (added 2026-08-19, Task 4.6):** ModID=63 (`CID=All-0`) now
  ingested as `alert` items. Valid-but-empty is the healthy steady state
  (CVFD precedent); Phase 0's "empty at survey time, skip" call is reversed —
  the point is being subscribed before the non-empty day. The `/RSS.aspx`
  catalog is robots-blocked, so `All-0` is the CVFD-pattern CID confirmed
  live against the endpoint; whether per-category alert feeds exist is
  unverified (one-time manual browser check would close it).
- **Link-back depth:** item-level permalinks (CivicAlerts.aspx?aid=N / Calendar.aspx?EID=N / conta.cc for NR-series).
- **Reliability guess:** high for feeds; medium for NR-series (off-domain links).

### chinohills-news-rss — Chino Hills news (CivicPlus)

- **Method:** CivicPlus RSS (`RSSFeed.aspx?ModID=1&CID=...`). Note: `/RSS.aspx` itself is robots-blocked on chinohills.org (catalog enumerated out-of-band); the feed endpoints themselves are fetchable.
- **Quirks:** teaser-only descriptions (117 chars vs 1,606 full text — same open-question-6 answer as Chino); volatile `<lastBuildDate>` re-hashes feed documents every run.
- **Alert Center (added 2026-08-19, Task 4.6):** ModID=63 (`CID=All-0`) now
  ingested as `alert` items; valid-but-empty on probe day, same steady-state
  logic as CVFD's Alert Center. Catalog page robots-blocked (noted above), so
  per-category alert CIDs are unverified.
- **Calendar (ModID=58): Community Calendar ingested as `event` items
  (2026-09-26).** Feed `RSSFeed.aspx?ModID=58&CID=Community-Calendar-14`,
  structured `calendarEvent:EventDates` / `EventTimes` / `Location` fields,
  item-level `Calendar.aspx?EID=N` links. Not the `All-calendar.xml` feed:
  that adds the McCoy Open Ride calendar (CID 28), one "Open Riding" entry
  per weekday plus arena closures, which would repeat in Today every
  morning. McCoy horse shows are lost with it; revisit if that matters. Gap
  first flagged 2026-09-19 in `reports/notes/shoppes-events.md`.
  **Guid quirk:** a CivicPlus calendar guid is `<EID URL>/<last-modified
  ticks>`, so an edited event arrives under a new guid. The brief's event
  selectors key on the EID (`eventKey` in `daily-brief.ts`); this had been
  double-listing edited Chino council meetings.
- **Link-back depth:** item-level (`CivicAlerts.aspx?aid=N`, 302s to canonical).
- **Reliability guess:** high.

### chinohills-agendas — Chino Hills agendas (AgendaQuick, NOT CivicPlus)

- **Headline finding (PLAN's assumption was wrong):** Chino Hills' CivicPlus Agenda Center is **decommissioned** (zero categories configured; its own UpdateCategoryList endpoint 500s on every catID). The authoritative agenda system is **AgendaQuick** (Destiny Software) at `agendaquick.chinohills.org:8086`: monthly listing `default.cfm?mt=ALL&month=M&year=Y` → meeting page `agenda.cfm?seq=N` → packet PDF. Laserfiche WebLink holds minutes but is genuinely robots-blocked (blanket `Disallow: /*.aspx`, respected — access gap documented; remedy is asking the City Clerk for allowlisted access).
- **Quirks:** AgendaQuick's robots.txt LOOKS like `Disallow: /` but those lines are a commented-out template example — it is fetchable (scraper header documents this so nobody "fixes" it back). "Agenda" PDFs are actually full packets (1.3MB–65MB, backup materials merged, restarting page numbers) — item split heuristic stops at the first numbering break and was cross-validated against AgendaQuick's clean HTML agenda rendering (exact item-count match on both sampled meetings). Minutes absent from AgendaQuick. Council rows link to Swagit videos (`/videos/<id>`), corroborating the Swagit scraper from the other direction.
- **Link-back depth:** document-level PDF URL with genuine `#page=N`.
- **Reliability guess:** medium-high (undocumented product, but structured and stable-looking; port 8086 URL is unusual — watch it).

### chinohills-swagit — Chino Hills council video transcripts (Swagit)

- **Method:** HTML — server-rendered listing at `chinohillsca.swagit.com` → `/views/<id>`; transcripts embedded in video pages as word-level `data-ts` anchors (`#transcript-fragments`); plain-text `/transcript` download used as the stable archived document.
- **No VTT/JSON caption endpoint exists** (8 shapes probed, all negative — endpoint log in reports/notes/chinohills-swagit.md).
- **Timestamp deep links:** **supported** (PLAN open question 3: `?ts=<seconds>` verified server-side — the response bakes in a `player.currentTime(N)` seek).
- **Quirks:** the new.swagit.com SPA listing renders empty without JS; use the legacy `/views/` path. Video pages embed per-request CSRF tokens → never byte-stable; attach items to the stable `/transcript` document instead.
- **Link-back depth:** timestamp-level (`/videos/<id>?ts=N`).
- **Reliability guess:** medium-high (undocumented but stable-looking endpoints; we are the reference implementation per PLAN).

### cvusd-board + youtube-captions — Chino Valley USD board

- **Method:** meetings index at `chino.k12.ca.us/224768_2` (redirects to current-year page; clean HTML table of Date | Type | Agenda | Minutes | Video) → one `event` item per meeting; yt-dlp auto-captions from the board YouTube channel (UCWKinB4PTb_uskobmwBF8pw) → transcript_segment items with `watch?v=ID&t=Ns` deep links.
- **Open question 4 answered:** neither BoardDocs nor Simbli (and not Finalsite as PLAN guessed) — CVUSD runs **ParentSquare SmartSites**; agenda PDFs are plain static files on `files.smartsites.parentsquare.com`, no board-management API behind them.
- **BLOCKER (policy decision pending):** `files.smartsites.parentsquare.com/robots.txt` is a blanket `Disallow: /` (SEO exclusion on a CDN asset bucket), so agenda-PDF full text is NOT ingested — respected, not bypassed. The item-splitting code is written and hand-validated (hierarchical `II.A.1.` numbering; 21 and 31 items on the two most recent agendas); it activates if a scoped exception is ever approved. Listing-level coverage (19 meetings, working source_urls) works today.
- **Quirks:** channel posts a ~1-min "closed session" stub alongside every full meeting (selection filters by title-date and duration); YouTube rolling-cue VTT needs consecutive-duplicate dedup; minutes live on auth-walled SharePoint personal-share links (dead end, noted).
- **Link-back depth:** timestamp-level for video, document-level for agenda PDFs (listing-level items).
- **Reliability guess:** high for YouTube captions; medium for the meetings page (CMS re-platform risk — it already moved once).

### chino-youtube-captions — City of Chino YouTube (chinotv3)

- **Added 2026-08-12** after reviewing cityofchino.org/167/Stay-Connected: the city's official channel posts full council meetings ("City of Chino Council Meeting - `<date>`") and study sessions, mixed with promo content (filtered by title). Auto-captions via yt-dlp, same shared machinery as the CVUSD channel (src/scrapers/youtube-shared.ts).
- **Why it matters:** completes the Chino recap bundle — Legistar gives agenda+votes, this gives the timestamped transcript (e.g. 2026-07-21 council meeting: 66 agenda items + 30 votes + 586 segments).
- **Quirks:** auto-generated ASR only (no manual caption track) — proper-name garbling applies, Gate 1c is the mitigation; meeting dates parsed from video titles join to Legistar dates.
- **Link-back depth:** timestamp-level (`watch?v=ID&t=Ns`).
- **Reliability guess:** high (city-operated channel, consistent title format).

### nws-alerts — National Weather Service alerts

- **Method:** api.weather.gov JSON API. **Zone CAZ048 covers BOTH Chino and Chino Hills** (PLAN open question 7 answered: the plan's CAZ560 guess was wrong; verified via `/points/33.99,-117.69` and `/points/33.95,-117.73`). County zone CAC071, fire zone CAZ248.
- **Quirks:** requires User-Agent header; robots.txt is a blanket crawler Disallow — documented public API, fetched with explicit skipRobots + justification. Supports ETag.
- **Link-back depth:** item-level (alert `@id` API permalink).
- **Citation points at our archive, not at the API (decided 2026-08-25).** The alert `@id` is permanent and machine-checkable and completely unreadable by a person — it serves raw CAP JSON — and there is no per-alert human page at NWS to point at instead: CAP's own `web` field is just `http://www.weather.gov`, and `alerts.weather.gov` no longer resolves (both checked 2026-08-25). Alert posts and the daily brief now cite `/source/<sha256>/#<CAP id>`, which renders the archived feed this post was built from, with the live NWS alert linked from it as the authority. `forecast.weather.gov/MapClick.php?zoneid=CAZ048` was the other candidate and is wrong for the same reason the ABC report page is: it shows whatever is active today, so a post dated August 24 would later cite unrelated weather.
- **Reliability guess:** high.

### abc-licenses — CA ABC license activity

- **Method:** HTML — `abc.ca.gov/licensing/licensing-reports/{new-applications,status-changes}/` server-render a DataTables table for the most recent business day when fetched with NO query string. The table includes hidden-but-present columns, among them a clean plain-text **City** field (PLAN open question 5: **yes, exact-match filterable**, no address parsing needed).
- **Blockers (documented, not bypassed; see reports/notes/abc-licenses.md):**
  - Date selection is a form POST to `/wp-admin/admin-post.php`, which robots.txt disallows (the `Allow: admin-ajax.php` carve-out doesn't cover it).
  - Independently, a Cloudflare edge rule 301-strips ANY query string on any abc.ca.gov URL, killing both `?RPTDATE=` selection and per-license detail links.
  - Net: only the current day's report is fetchable → poll daily (fits the Phase 2 systemd-timer design); no historical backfill; per-license deep links broken (intended URL preserved in `meta.attempted_detail_url`).
- **Provenance caveat:** source_url = the report page, which is NOT date-stable (tomorrow it shows a different day). Flagged against PLAN's citation constraint — Phase 1 should cite the archived raw document alongside the live link.
- **Citation points at our archive, not at the report page (shipped 2026-08-25).** Every ABC citation is now `/source/<sha256>/#row-<n>` — the archived report bytes a post was read from, rendered for a person, with the live abc.ca.gov page linked from it as the authority. The tracker (Tier A) and the weekly narrative (Tier B, via the bundle's `allowedUrls`, so the citation gate can only clear a URL that resolves) both use it.
- **The archive page renders an EXTRACT, and says so.** Reports are statewide: the 2026-08-12 status-changes report held 410 rows across 183 cities, two of them in Chino. The page shows the rows whose premises city we cover, states how many of how many, and links the full report. Each row's **mailing address and escrow agent are omitted** — a mailing address is frequently a sole proprietor's home, and neither column backs a claim published here. Recorded in EDITORIAL.md under "Archive-backed citations".
- **The anchor is the row's position in the report, not the licence number.** 78 of those 410 rows repeat a licence number (a licence can change status more than once in one report), so a number-based anchor would send a citation about one status change to another. `meta.row_index` carries the position; items ingested before 2026-08-25 have none and their citations degrade to the whole-document page rather than to a fragment that matches nothing.
- **Backfilling already-published tracker posts is still open.** Changing a published post's `sources` is a content edit and needs the visible-correction treatment; posts generated from 2026-08-25 carry the new citation automatically.
- **Link-back depth:** document-level, date-unstable (weakest source in the registry on this axis).
- **Reliability guess:** medium (data is clean; access is adversarial-edge-dependent).

### sbsheriff-news — SB County Sheriff (Chino Hills station)

- **Headline finding:** Sheriff press-release distribution has moved OFF the WordPress site onto **Nixle** — one third-party channel per station (`local.nixle.com/sbsd---chino-hills-police-department/`). The WP site's post feed (`wp.sbcounty.gov/sheriff/feed/`) is valid RSS but structurally empty (0 posts ever); the "Chino Hills" WP category is dead (count 0, last used ~2021). PLAN's `/sheriff/news/feed/` guess is stale (404).
- **Nixle disposition (decision 2026-08-12):** recognized as a PRIMARY source (the department's official press channel), but NOT scraped — Everbridge's Nixle resident ToS expressly prohibits automated scraping of Service web pages (search engines excepted; verified in the ToS text 2026-08-12). Ingestion path: **email subscription** to the Chino Hills channel (the service's intended delivery mechanism), parsed from a mailbox we control; source_url = the nixle.us permalink carried in each message. Page-structure groundwork (permalinks, timestamps, cadence) recorded in reports/notes/sbsheriff-news.md. **Cadence correction (2026-08-17):** the "~1 msg per 1-2 weeks" figure overstates what was measured. The 2026-08-12 probe saw the three most recent messages at "3 weeks 5 days ago", "4 weeks ago", "4 weeks ago" — a mid-July cluster followed by silence, i.e. bursty with month-long gaps, not weekly. The channel has published nothing since ~2026-07-16, which predates our subscription and explains the empty safety topic.
- **sbsheriff-nixle-mail (built 2026-08-13):** a controlled mailbox is subscribed (the address is deployment config in .env, not tracked here); ingester `src/scrapers/sbsheriff-nixle-mail.ts` (key `sbsheriff-nixle-mail`, method `email`) polls Gmail All Mail over IMAP (imapflow + mailparser, BODY.PEEK; marks ingested messages read, never moves/deletes — so a Gmail filter may archive Nixle mail), matches on the +nixle alias or a Nixle sender, stores the raw .eml content-addressed, and ingests ONLY messages carrying a nixle.us permalink (external_id = the permalink code; confirmations/service mail skipped — provenance rule). All items Tier C (`meta.tier`). Skips cleanly with a note when NIXLE_IMAP_USER/PASSWORD are unset in .env.
- **cym-newsletter-mail (built 2026-12-11):** Chino Youth Museum events. chinoyouthmuseum.com does not allow automated access, so the museum's Mailchimp newsletter (from `CYM@cityofchino.org`, same mailbox and IMAP credentials as Nixle) is the source. Every event is a flyer image with no alt text, so each flyer is read by the `vision` LLM task (DO `nemotron-3.5-super-vl`, one image per call; the model caps at 4). Flyers are the email's own embedded images on mcusercontent.com, fetched as a mail client renders them (robots skipped for those URLs only; list-manage tracking links never fetched); each is read once and archived after a successful read, which also skips the museum's resends. `source_url` is the campaign's public archive page (`usN.campaign-archive.com`, from the unsubscribe link's u=/c=), linked for readers and never fetched. Because calendar items are zero-LLM (EDITORIAL.md), every event is stored with `meta.review: "pending"` and stays off Today and the calendar until approved with `npm run cym:review`.
- **Template assumptions were wrong — corrected 2026-08-17 against real mail.** The source ingested 0 items for its first four days while reporting "no Nixle messages found yet". Three errors, all from reading the shape off the web channel page rather than an email:
  - **Permalink:** emails carry `https://local.nixle.com/alert/<numeric id>/?sub_id=0`, NOT the `nixle.us/<CODE>` short link. external_id is now the numeric alert id. The short-link form is kept as a fallback but has never been observed in mail.
  - **Subject prefix:** real subjects read `Advisory Message: …`, not `Advisory: …`, so `meta.priority` was silently null on everything.
  - **Channel:** the Chino Hills channel URL was hardcoded into every item's `meta.channel`. It is now derived per message from the sender local part (`sbsd---headquarters@emails.nixle.com` → `sbsd---headquarters`), because the mailbox receives more than one channel.
  - HTML parts wrap every link in AWS `awstrack.me` click tracking with the target percent-encoded; the permalink patterns deliberately do not match those, so source_url stays a clean canonical URL.
- **Scope discovery (2026-08-17):** a Nixle subscription delivers every agency channel covering the subscribed area. Live mailbox contents are dominated by **SBSD - Headquarters** (county-wide) and **SBSD - Central**, carrying releases for Loma Linda, Mentone, Hesperia, and Rialto. First real run: 6 items, **0 of 6 mentioning Chino or Chino Hills**. The Chino Hills station channel has published nothing since the 2026-08-13 subscription. Everything is ingested with `meta.chinoRelevant` flagged, not filtered (same policy as sbcfire-news).
- **Publishing (operator decision 2026-08-17):** these auto-publish in full, body text included, without the Tier C per-item acknowledgment — see EDITORIAL.md "Agency alert channels". Generator is `src/tiera/nixle-releases.ts`; it publishes only `chinoRelevant` releases from the last 30 days and holds anything indicating a minor.
- **What IS ingested:** the one live on-site source — county-wide Coroner press releases (`/sheriff/media-center/coroner-press-release/`, rolling ~6-week window, no per-item permalinks — all items share the page URL, a documented link-depth limitation).
- **Editorial note:** Tier C source — bodies name private individuals (incl. minors) verbatim; human review always required (see PLAN Phase 1).
- **Link-back depth:** document-level only (no per-item permalinks on the Coroner page).
- **Reliability guess:** low for Chino Hills specificity (the station-specific channel is off-limits by policy); the practical Chino Hills police-news channel decision belongs in Phase 1 editorial rules.

### chino-p2c — Chino PD "Police to Citizen" portal (PROBED, NOT INGESTED)

- **Probed 2026-08-17** (full log: `reports/notes/chino-p2c.md`) while investigating an empty safety topic. Chino PD is a **municipal department**, not an SBSD contract station — so unlike Chino Hills, no Chino police news will ever arrive through the Nixle channels. There is currently **no incident-level Chino PD source in this registry**.
- **Finding:** `p2c.cityofchino.org` runs CentralSquare P2C with the data modules switched off. `/summary.aspx` (event search) and `/dailybulletin.aspx` both 302 back to `/main.aspx` — present in the build, disabled. `/arrest.aspx`, `/warrants.aspx`, `/inmate.aspx`, `/cadcalls.aspx` 302 to `/PageNotFound.aspx` — not installed. Only the citizen incident-reporting module is live.
- **robots.txt is permissive** (`Disallow: /admin/` only). This is a publishing choice by the city, not a policy or technical block — the distinction that makes it an *ask*, not a workaround.
- **Live lead:** `/jqHandler.ashx?op=s` returns 200 with a well-formed jqGrid envelope (`{"total":"0","records":"0","rows":[]}`) — the data backend is wired, its backing module just has nothing enabled behind it. If the city ever turns on the daily bulletin, that endpoint is the likely structured-JSON path.
- **Remedy (same shape as the CVUSD and Laserfiche gaps):** ask Chino PD's PIO or the City Clerk whether the daily bulletin and event search can be enabled for public view. Nothing to scrape in the meantime.
- **Link-back depth:** n/a (not a source yet).

### nws-forecast — NWS daily forecast (both cities)

- **Added 2026-08-17 (Phase 4).** Same documented API as nws-alerts, same
  skipRobots justification. Gridpoints verified via `/points`: Chino →
  `SGX/47,73`, Chino Hills → `SGX/45,71` (adjacent cells; both ingested,
  city-tagged in meta).
- **Quirks:** forecast periods churn on every NWS update; items refresh in
  place via (document url, item_type, external_id) with external_id =
  `<grid>:<period start ISO>`. source_url is the reader-facing
  forecast.weather.gov MapClick page, not the JSON API URL.
- **Link-back depth:** document-level (city forecast page; period-level anchors
  don't exist on MapClick).
- **Reliability guess:** high.

### sbcfire-news — San Bernardino County Fire news

- **Added 2026-08-17 (Phase 4).** Standard WordPress RSS at `sbcfire.org/feed/`
  — press releases, major-incident news, PIO podcasts. County-wide; Chino
  Valley relevance flagged in `meta.chinoRelevant`, not filtered at ingest.
- **Quirks:** feed carries full article HTML in `content:encoded` (unlike the
  CivicPlus teasers) — the scraper reads it directly; robots.txt fetch was
  bot-blocked to an external recon tool but the pipeline's own client fetches
  the site normally.
- **Link-back depth:** item-level (stable WordPress slugs).
- **Reliability guess:** high.

### cvfd-news — Chino Valley Fire District (CivicPlus)

- **Added 2026-08-17 (Phase 4).** Third CivicPlus instance in the registry;
  feed catalog is openly enumerable at `/RSS.aspx` (NOT robots-blocked here,
  unlike cityofchino.org). Ingests News Flash (news_release), Alert Center
  (alert), Calendar (event). Agenda Center (ModID=65, per-committee feeds)
  deliberately left for a future governance scraper.
- **Quirks:** all three feeds were empty on the first run — the district posts
  sparingly, and an empty Alert Center is the desired steady state (a non-empty
  run is an active emergency). Calendar items get occurred_at from
  `calendarEvent:EventDates/EventTimes` (Pacific local → UTC via the shared
  `localDateTimeToIso`), falling back to pubDate.
- **Link-back depth:** item-level (CivicAlerts.aspx?AID / Calendar.aspx?EID).
- **Reliability guess:** high (platform proven twice over); content volume low.

### sbclib-events / sbparks-events / cbwcd-events / yanksair-events — Tribe Events calendars

- **Added 2026-08-17 (Phase 4).** Four WordPress + The Events Calendar sites
  sharing one scraper core (`src/scrapers/tribe-events.ts`): REST API at
  `/wp-json/tribe/events/v1/events`, stable per-event permalinks, structured
  categories. First run: 152 + 2 + 20 + 4 events respectively.
  - **sbclib-events** — `library.sbcounty.gov`, venue-scoped to Chino (1181),
    Chino Hills/Thalman (1250), Cal Aero (1241). **Never use sbclib.org** — its
    Cloudflare WAF 403s everything, including real browsers; the county
    hostname serves the identical WordPress openly.
  - **sbparks-events** — `parks.sbcounty.gov`, venue-scoped to Prado (1897).
  - **cbwcd-events** — `cbwcd.org`, whole calendar (the district IS the
    coverage area): Water Wednesdays, compost giveaways, free workshops.
  - **yanksair-events** — `yanksair.org`, whole calendar. robots.txt lives at
    the `www.` hostname only and asks `Crawl-delay: 10` (honored via an extra
    8s request gap on top of politeFetch's 2s floor).
- **Quirks:** the events JSON re-hashes as dates roll → fresh document every
  run; items pin to first capture via resolveDocumentId. external_id is
  `<event id>:<utc_start_date>` because per-occurrence id uniqueness for
  recurring events was not verified.
- **Link-back depth:** item-level (`/event/<slug>/[<date>/]`).
- **Reliability guess:** high (county sites match the proven sheriff/library
  infra); medium for yanksair (small-org WordPress).

### chinotheatre-events — Chino Community Theatre (season page)

- **Added 2026-09-04.** 52 performances across 6 shows on the first run. The
  theatre's own domain 301-redirects into a **Google Sites** site; the season
  page is the only machine-readable surface (no API, no RSS, no iCal).
- **Method:** HTML over
  `https://sites.google.com/view/chinocommunitytheatre/2026-season`
  (the `?authuser=0` Google appends is droppable).
- **Quirks — read these before touching this scraper:**
  - Google Sites class names (`zfr3Q`, `C9DxTc`, …) are **auto-generated hashes
    that change on every page edit**, so nothing selects on them. Titles are
    found by an inline-style fingerprint (a span that is italic AND
    `font-weight:700`) whose *own* text is all-caps; dates by text pattern.
  - Two real traps that a simpler rule falls into, both found in live markup:
    an `AUDIENCE ADVISORY:` paragraph is bold-but-not-italic and would be read
    as a new show, swallowing The Full Monty's dates; and POTUS's title
    paragraph is mixed-case once its subtitle is included, so a
    whole-paragraph-uppercase rule misses it.
  - **Date formats are inconsistent on one page**: `January 16, 17, 23, 24, 30,
    31 at 7:30pm` vs `Sept 18, 19, 25, 26, Oct 2, 3 @ 7:30pm`. A single clause
    can switch months mid-list, and one paragraph can hold two clauses joined
    by `;`.
  - **"Theatre on the Edge" is a festival banner, not a show.** Its two
    one-acts (Dead Man's Cell Phone, POTUS) carry their own date lists and run
    on alternating dates. The banner correctly produces zero items.
  - Each date expands to **one item per performance**, and evening/matinee on
    the same date are distinguished by time in the `external_id`
    (`2026-01-24-1930-…` vs `2026-01-24-1430-…`).
  - **The year is read from the page `<title>`** ("… 2026 Season") and applied
    to every date. This is the most fragile thing here and it fails *silently*:
    a season crossing a calendar-year boundary, or this URL reused for a new
    season without a title update, produces wrong years rather than an error.
    A missing `<year> Season` marker does throw.
- **robots.txt:** `sites.google.com` disallows `/feeds` and `/*/_/` (with
  `Allow` for `/*/_/rsrc/` and `/_/atari/*`). The season path contains no `/_/`
  segment and is permitted. Verified 2026-09-04.
- **Ticket site (probed 2026-09-04, NOT ingested):** the theatre sells through
  SeatYourself (`search.seatyourself.biz/webstore/accounts/chinocommunitytheatre`),
  whose robots.txt is fully open. One public JSON endpoint exists —
  `/legacy/index/event-info/chinocommunitytheatre` returns performance ids
  mapped to show titles — but it carries **no dates**. Dates live behind DWR, a
  stateful Java RPC; its debug interface is 404 and `/legacy/accounts/` and
  `/legacy/index/price-codes/` both 303 to a login. Useful later only as an
  on-sale cross-check, not as a date source.
- **Link-back depth:** page-level (the season page). Individual performances
  have no permalink of their own.
- **Reliability guess:** LOW. A volunteer theatre's hand-edited Google Sites
  page is the highest-churn source in this repo; expect to re-diagnose it
  within a season or two.

### cvusd-calendar — CVUSD district + high school calendars

- **Added 2026-09-04.** Five calendars behind one scrape key: the district plus
  Chino High, Don Lugo, Ayala and Chino Hills High. This is the source that
  reaches **school performing arts** — Ayala's Madrigal Feast (4 performances),
  Winter and Jazz concerts, ITS Showcase, Music in Motion; Don Lugo's Fall
  Theater Production (3 performances). Nothing else the brief reads carries any
  of it. First run: 147 events.
- **Method:** API. Unauthenticated first-party JSON on the district's own
  domain:
  `GET https://<host>/api/calendars/<id>/events?start_date=&end_date=&view_source=event-slider`
  → `{ success, data: { events: [...] } }`. No auth, no cookie, no token.
- **Endpoint discovery (this is the useful part):** the calendar page renders an
  EMPTY container and populates it client-side, so the HTML is worthless, and
  every feed convention 404s (`/rss`, `/feed`, `/site/RSS.aspx`, `/ical`,
  `/calendar.ics`, `/events.ics`, `/api/calendar`, `/api/events`;
  `/calendar/feed` 302s to a login). The endpoint came from reading the page's
  own bundled JS at `/dist/assets/EventsRepository-*.js`. **There is no public
  ParentSquare API** — this is the district's SmartSites backend, not
  parentsquare.com.
- **Calendar ids** (from each site's `data-calendar=` / `calID=`, verified live):
  district 134999, Chino High 135000, Don Lugo 135001, Ayala 135002, Chino Hills
  135003.
- **Quirks:**
  - **Board of Education meetings are dropped from the district feed** (4 on the
    first run). `cvusd-board` already ingests them with agendas, minutes and
    video; ingesting both would double every board meeting in a brief.
  - **Chino Hills High was empty for the fall on 2026-09-04** while a full-year
    query returned 31 events ending 2026-08-10 — the school had not posted its
    fall calendar yet. An empty calendar is a note; only *every* calendar
    failing throws.
  - Timed events carry a correct DST-aware offset in `start_datetime`
    (`-07:00` in September, `-08:00` in December) and are trusted verbatim.
    All-day events give a bare date and are resolved to LA midnight.
  - Multi-day all-day spans are expanded by the API into **one row per day**, so
    "Winter Break" arrives as ~20 items sharing one `source_url`. They dedupe to
    one per day in `selectTodayEvents`; the archive is chattier than the brief.
  - `external_id` is `<event id>:<start_date>` — the numeric id is per-event,
    not per-occurrence, so a recurring event would collide on id alone.
- **robots.txt:** disallows only `/admin`, `/*lesson_plan`, `/userFiles`;
  `Crawl-delay: 5`, honored with a 3s gap on top of politeFetch's 2s floor.
  `/api/` is unrestricted. Identical on every school subdomain. The asset host
  `files.smartsites.parentsquare.com` is `Disallow: /` and is never touched.
- **Link-back depth:** item-level (`/event_view?event_id=…&calIDref=…`).
- **Reliability guess:** medium-high — a real JSON API with a stable envelope,
  but undocumented and discovered from shipped JS, so it carries no contract.
  Calendar ids are data values rather than content-hashed asset names, so they
  are plausibly stable; unproven over time.

### planesoffame-events — Planes of Fame Air Museum (events calendar)

- **Added 2026-09-04.** The second Chino Airport museum after yanksair-events,
  and the only museum in the Chino Valley museum survey with a machine-readable
  public calendar. **Not WordPress** — `/wp-json` and the Tribe events endpoint
  both 404, and there is no RSS or iCal anywhere on the site — so this is a
  hand-written parser over the server-rendered listing at `/events-calendar`,
  not a `tribe-events.ts` client. First run: 5 events.
- **Method:** HTML. One `.nice-shadow` block per event; date in
  `.bold.center` as `5<sup>th</sup> of September, 2026`, title and permalink in
  `a.block.h3`, blurb in `.overflow-hidden`.
- **Quirks:**
  - The date header carries **no time**. Start times appear only in body prose
    ("… Saturday, September 5, 2026 at 10:30am"), so `extractTime` recovers
    them and an event with no time in the prose is stored `allDay`.
  - The museum lists **off-site appearances** at other people's airshows
    (Central Coast AirFest, Santa Maria) with the anchor pointing at that
    show's own domain. These are ingested whole but flagged `meta.offsite`,
    and `isRenderableEvent` in the daily brief drops them from Today — an
    airshow 200 miles away is not a Chino Valley event.
  - Wall-clock times are America/Los_Angeles and converted via
    `localDateTimeToIso` (shared with the CivicPlus scrapers), so the PDT/PST
    boundary is handled: Oct 3 10:30 → 17:30Z, Nov 7 10:30 → 18:30Z.
  - Zero parsed blocks **throws**. The Hangar Talk series runs monthly and the
    page always lists months ahead, so an empty parse means the markup moved
    (chinohills-swagit precedent).
- **robots.txt:** disallows `/doc/`, `/install/`, `/lib/`, `/modules/`,
  `/module_custom/`, `/plugins/`, `/scripts/`, `/tmp/`, `/assets/`, with
  `Allow` re-opening `/assets/css|images|sitemaps|themes/`. `/events-calendar`
  is unrestricted. Verified 2026-09-04.
- **Link-back depth:** item-level (`/events-calendar2/Hangar-Talk-<n>`);
  off-site events link to the host show's own site.
- **Volume:** ~1-2/month (monthly Hangar Talk + occasional special flights).
- **Reliability guess:** medium — small-org custom CMS, no API contract, and
  the parser depends on presentational class names that a redesign would move.

### shoppes-events — The Shops at Chino Hills — REJECTED on ToS (2026-09-19)

- **Probed 2026-09-19, not built.** The property's Terms of Use (effective
  2026-01-26) state: "You may not use spiders, robots, data mining techniques
  or other automated devices or programs to catalog, download or otherwise
  reproduce, store or distribute content available on the Site." That is the
  Nixle / KTLA / Champion class — a binding prohibition on automated ingestion
  of any kind, which binds regardless of robots posture. A separate clause
  grants use of the Content for "personal, educational, noncommercial use
  only" and forbids copying it "on any network computer", which forecloses the
  raw archive as well as publication. No scraper file, no registry key, no
  `tos-config.ts` entry (nothing to drift-check on a source that is not
  ingested). Trail in `reports/notes/shoppes-events.md`.
- **There is no robots.txt.** `/robots.txt` returns HTTP 200 carrying the
  Next.js SPA shell, byte-identical to what a nonexistent path returns, so our
  parser would read zero groups and allow everything. Absence of robots.txt is
  not permission; it is one gate missing and the other one shut.
- **Correct a wrong assumption while we are here:** PRODUCT.md filed this under
  "the JS-rendered calendars" alongside CVUSD and Chaffey. It is not
  JS-rendered. The whole event list is server-rendered into `__NEXT_DATA__` on
  `/events` (`props.pageProps.sectionsData.events_list_container.events[]`),
  per-event pages repeat it under `event_container` with a schema.org `Event`,
  and `/sitemap.xml` lists every event permalink. Had the terms permitted it,
  this would have been an easy HTML source — about a day's parsing work. The
  one real quirk: `occurrence_type` is either `time_range` (dated one-offs) or
  `date_range` with a null `end_date` (standing attractions), and the second
  shape must not be stored as a one-day event.
- **The events remain reachable through their organizers.** The Heritage
  Farmers Market is already cited to `heritagefarmersmarket.org/chino-hills`
  in the daily brief; the Wine Walk is a Chino Hills Community Foundation
  event (`chinohillsfoundation.com`, robots fully open, terms not yet read);
  the Moon Festival is CAACH's. The mall is the venue, not the publisher.
- **"Title and link only" does not open a door (asked 2026-09-19).** Not for
  an automated one: the robot clause governs the fetch, not the publication,
  and `fetchDocument` plus `insertItem` trip it before anything renders. A
  human hand-entering a line is a different and narrower question — the terms
  carry no linking clause at all (the only `LINKS` section is outbound), and
  facts are not theirs — but it puts a recurring manual task on an operator
  this project is designed not to require, and buys nothing over citing the
  organizer. Full reasoning in the note.
- **Revisit only on a terms change or written permission** to
  `webmaster@placewise.com` (the channel the terms name), covering automated
  retrieval and storage, not just publication.

### champion-news — The Champion Newspapers (TownNews Blox CMS)

- **STOPPED 2026-08-26 — not ingested, pending written permission.** The
  Champion's terms prohibit scraping, data gathering, and incorporating content
  into a database, archive or cache, without permission. EDITORIAL.md rejects
  KTLA on weaker wording. The scraper is out of `src/scrapers/registry.ts` and
  out of the press group in `scripts/run-group.sh`, so nothing can invoke it;
  the file is kept and the `tos-config.ts` entry stays so the weekly drift
  check keeps watching their terms. Full reasoning in EDITORIAL.md under
  "Student press and broadcast feeds". Everything below describes the source as
  built, and applies again only if the Publisher grants permission.
- **Added 2026-08-18 (Phase 4 Task 4.2).** Weekly community newspaper covering
  Chino and Chino Hills. Ingests Saturday edition sitemaps from
  `championnewspapers.com/tncms/sitemap/editorial.xml` (capped at 15 candidate
  articles/run).
- **Quirks & Policy (see reports/notes/champion-news.md):**
  - Fail-closed robots compliance (`failClosedRobots: true`) and redirect protection.
  - Terms of service tracked in `source_tos_status` with weekly drift checks (`scripts/check-tos-drift.ts`). Each check archives the page it hashes, so a drift can be read as a diff: `node scripts/check-tos-drift.ts --diff champion-news`.
  - **This terms page is not stable, and is scoped because of it.** Blox
    renders the paper's current most-read and most-commented lists into the
    same page, so its bytes change whenever the Champion publishes; the
    2026-08-23 hold was those sidebars and one new nav link, with no change to
    a word of the terms. The gate still hashes the raw bytes, but the source
    carries a `scope` (`article#staticpage`, minus `[id^=tncms-region]`, with
    an anchor phrase and a 20,000-character floor) so a drift can be reported
    as volatile-only and cleared with `--attest` instead of a re-read. Verified
    against the 2026-03-11 archived copy: 26,604 characters of non-volatile
    text, identical five months later. Attestation is leased — 8 in a row or 90
    days, then `--rebaseline` makes you read them.
  - Summaries are sentence-bounded teasers ($\le 280$ chars, $\le 40$ words) for attribution. Secondary press links wear crate styling (`.stamp--attribution`), never violet.
  - Silent-drift alarm: three consecutive failed runs, or three consecutive runs that succeed while extracting 0 items, fail the brief watchdog unit (`checkDegradedSources`).
- **Link-back depth:** item-level (`/community_news/article_<uuid>.html`).
- **Reliability guess:** high (stable TownNews sitemaps).

### dailybulletin-news — Inland Valley Daily Bulletin (MediaNews Group WordPress)

- **RESUMED 2026-10-09** on written permission from SCNG (Toni Sciacqua):
  link to headlines and excerpts; no feeds, no paywall exceptions. Stopped
  2026-09-26 (#77) meanwhile. The reply is silent on the AI clause (§3.1(iv));
  see EDITORIAL.md.
- **Added 2026-08-18 (Phase 4 Task 4.2).** Regional daily newspaper covering
  Chino and Chino Hills municipal news. Ingests articles from dedicated Chino
  and Chino Hills location hubs (`/location/california/san-bernardino-county/...`,
  capped at 15 candidate articles total/run).
- **Quirks & Policy (see reports/notes/dailybulletin-news.md):**
  - Fail-closed robots compliance (`failClosedRobots: true`) and redirect protection.
  - Terms of service tracked in `source_tos_status` with weekly drift checks (`scripts/check-tos-drift.ts`). Each check archives the page it hashes, so a drift can be read as a diff: `node scripts/check-tos-drift.ts --diff dailybulletin-news`.
  - Summaries are sentence-bounded teasers ($\le 280$ chars, $\le 40$ words) for attribution.
  - Cross-outlet deduplication gives Champion precedence when covering the same story.
  - Silent-drift alarm: three consecutive failed runs, or three consecutive runs that succeed while extracting 0 items, fail the brief watchdog unit (`checkDegradedSources`).
- **Link-back depth:** item-level (`/YYYY/MM/DD/article-slug/`).
- **Reliability guess:** high.

### quest-news / bulldogtimes-news / breeze-news — student press (SNO platform)

- **Added 2026-08-19 (Phase 4 Task 4.7, operator decision).** Three student
  papers on School Newspapers Online (WordPress): Quest News (Don Lugo HS,
  `dalquestnews.org`), Bulldog Times (Ayala HS, `ayalabulldogtimes.org`),
  The Breeze (Chaffey College, `thebreezepaper.com`). One shared feed-press
  scraper core; verbatim feed title + sentence-bounded teaser (Tier A).
- **Locality:** the HS papers are inherently local (`meta.city` = the
  school's city at ingest); The Breeze is Rancho Cucamonga-centric, so only
  text-matched Chino items surface.
- **ToS:** none of the three has a reader-facing ToS (verified 2026-08-19;
  The Breeze's only "terms" link is a donation-checkout ToS on snosites.com).
  Each source's robots.txt is tracked in `source_tos_status` as the binding
  access document instead. The two HS papers serve byte-identical SNO
  template robots (`Disallow: /cgi-bin/`, `/?s=`, `/*?*`; Crawl-delay 6 —
  one feed fetch per run stays inside it).
- **Quirks:** school-calendar dormancy is the steady state (Quest quiet
  since 2026-04-16, Bulldog Times since 2026-05-21, Breeze gaps ~7 weeks over
  summer) — the source's entry in `src/scrapers/quiet-policy.ts` keeps the
  drift watchdog quiet; the papers light up when the school year restarts (~September).
- **Link-back depth:** item-level (WordPress permalinks).
- **Reliability guess:** medium (small-org WordPress, platform-stable; content
  cadence follows the school year).

### nbc4-news — NBC4 Los Angeles (keyword-filtered)

- **Added 2026-08-19 (Phase 4 Task 4.7, operator decision superseding the
  same-day recon rejection).** Regional TV firehose ingested from the ONE
  robots-Allowed feed URL (`/?rss=y&most_recent=y` — the plain `?rss=y`
  variant is not the allowed form), filtered at ingest to items matching
  `\bchino(\s+hills)?\b` in title/description. Rolling same-day window,
  ~25 items/fetch, most runs insert 0 — normal (declared in
  `src/scrapers/quiet-policy.ts`).
- **ToS:** NBCUniversal general terms reviewed 2026-08-19 (tracked in
  `source_tos_status`): no clause restricts automated access, scraping, RSS
  use, or headline link-back.
- **Quirks:** feed descriptions carry FULL article text — only the
  sentence-bounded teaser is ever stored (copyright limit, EDITORIAL.md).
  Expected surfaced volume is low: their Chino coverage skews
  crime/accidents, which the policy filter excludes by design.
- **Link-back depth:** item-level (article permalinks).
- **Reliability guess:** high (major-market CMS, stable feed).

**HELD 2026-11-06, pending an operator decision.** The entry above tracks
NBCUniversal's corporate terms, but the station's own page,
`nbclosangeles.com/terms-of-service/`, says "You may also not use any software
robots, spider, crawlers, or other data gathering or extraction tools ... to
access, acquire, copy, monitor, scrape or aggregate Content". That is the clause
class KTLA was rejected on. Last successful run 2026-08-23, and no item from this
source has ever been stored. Unregistered and out of the press group, the same
treatment as the Champion, so nothing can invoke it.

### sbcsentinel-news / ievoice-news — regional press (keyword-filtered)

- **Added 2026-11-06 (operator decision).** Each reads one WordPress search feed
  per run (`/search/chino/feed/rss2/`) and keeps items whose title or description
  names Chino, through the shared `feed-press.ts` core.
- **ToS:** no terms of use located on either site. robots.txt is tracked as the
  binding access document. IE Voice disallows query-string URLs, so the path form
  of the feed is required. Its sister site, Black Voice News, blocks bots.
- **Quirks:** the Sentinel publishes a Friday batch and its search feed includes
  legal notices, which the filter drops. A roundup naming Chino only in its body
  is not ingested, so expect low volume from IE Voice.
- **Link-back depth:** item-level (WordPress permalinks).

### rov-results — San Bernardino County Registrar of Voters

- **Added 2026-11-06.** One daily read of the county's results page, which
  holds every contest in the election. Contests for Chino, Chino Hills and
  `Chino Valley ...` bodies are stored as `election_result` items and updated in
  place as counts change. The brief shows them for 30 days after the election,
  without the "unofficial" line once the county labels them certified.
  `/elections/<date>/` shows them permanently and is revised about weekly when
  the counts change (`src/pipeline/election-page.ts`).
- **Quirks:** `results.rov.sbcounty.gov` froze at the election-night report
  (Summary Report #5) for 2026-11-03; the canvass and the certified results
  went to the vendor page
  `livevoterturnout.com/ENR/sanbernardinocaenr/3/en/Index_3.html` (switched
  2026-11-29). That URL is per election, so update `RESULTS_URL` for the next
  one. Identity leads with the election date. Zero-vote write-in rows are
  dropped.
- **Link-back depth:** page-level.

### local creators (TikTok) — hand-picked, NOT a source

- **Added 2026-11-07 (operator decision; EDITORIAL.md "Local creators").** Not
  a scraper and not in the registry: the operator pastes TikTok video links
  into the dashboard (`src/admin/creators.ts`). State lives in the `creators`
  and `creator_posts` tables. `src/creators/export.ts` writes
  `content/creators/{creators,videos}.json` for `/creators/`, and the daily
  brief renders posts featured since the previous brief.
- **Contact with TikTok:** none on the page level. A full
  `/@handle/video/<id>` URL carries everything we need. A share short link
  (`vm.tiktok.com`, `tiktok.com/t/`) is resolved by reading the redirect's
  Location header only (HEAD, `redirect: manual`, TikTok hosts only).
- **oEmbed probed 2026-11-07 and not used:** `tiktok.com/oembed` answers 200
  with a player iframe for any numeric id, including ids that do not exist, and
  no longer returns `author_name` or `title`. It cannot confirm that a video
  exists or whose it is, so the creator's identity comes from the URL path. A
  creator not yet on the list is added from it, without consent; a removed
  creator is refused until re-added by hand.
- **Player:** `https://www.tiktok.com/player/v1/<id>`, embedded in the card
  as a lazy-loaded iframe that does not autoplay (changed 2026-11-28; before
  that it was inserted on click). The frame loads from `www.tiktok.com`, plus
  TikTok CDN and telemetry hosts inside its own frame, as the card nears the
  viewport. A page without a creator card still makes no request to TikTok. A deleted or private video shows TikTok's "unavailable" state inside
  the player. Nothing on our side detects that, so take such posts down by
  hand.
- **Planned (not built):** TikTok Display API (`video.list`, creator OAuth) to
  queue consenting creators' Chino-related posts for review. This is blocked
  on TikTok app review and on written agreement to news-site use (the
  Developer Terms say "personal" basis).

### ktla — REJECTED on ToS (2026-08-19; do not revisit without a terms change)

- `/feed/` is robots-permitted for our UA and live-fetchable (the 403
  anti-bot wall guards HTML pages, not the feed), but Nexstar's Terms of Use
  expressly prohibit any robot/spider "for any purpose" and any "data
  gathering or data extraction practices for any purpose" — a binding ToS
  prohibition on automated ingestion of any kind (Nixle class). The
  geo-targeted `/tag/chino-hills/feed/` is additionally robots-blocked
  (`Disallow: /tag/` for all agents). Terms read once in a human browser
  2026-08-19 (the terms page itself 403s bot clients); trail in
  reports/notes/ktla.md.

### chinohigh-sports / ayala-sports / donlugo-sports — HS athletics (Home Campus)

Three of the four CVUSD high schools run athletics on the Home Campus platform,
so one scraper core (`homecampus-sports.ts`) serves all three. Chino Hills has
no Home Campus site and is a separate source.

- `POST /wp-json/sports/v1/main-teams` returns structured schedule and score
  rows. **No cookie, nonce or session** — verified with plain curl 2026-08-19
  and again on 2026-08-23. School ids are platform-global and shared with the
  CIF-SS widget: Chino High 103 (`www.chinohighathletics.com`), Ayala 28
  (`www.ayalasports.com`), Don Lugo 143 (`www.donlugosports.com`).
- **One request per school per run.** `per_page: 100` over a bounded date
  window (14 days back, 21 forward) returns the whole window in a single
  response; the default of 20 paginates a season across 17 pages.
- **Citation never points at the API.** Responses carry `x-robots-tag:
  noindex` — an indexing directive, not an access prohibition, so fetching is
  mechanically compliant, but a reader must land on the school's own page.
  Items cite `/varsity/<sport>/schedule-results`, resolved by scraping the
  slugs out of the school's nav. Derivation alone does not survive contact:
  "Football (11 person)" is served at `/varsity/football/`, and
  "Swimming & Diving, Boys" at `/varsity/swimming-diving-boys-3/`. When no slug
  matches, the item cites `/schedule/` rather than a constructed URL that 404s.
- **Item identity is the platform `id`, and there is one `item_type` (`game`)
  for played and unplayed games alike.** `event_identifier` encodes the date,
  so a rescheduled game would arrive as a new item; and splitting played from
  unplayed would open a second row the moment a scheduled game gained its
  score.
- **`result_remark` is deliberately not ingested.** It is free text, and free
  text about a high school game is where a minor's name would appear.
  EDITORIAL.md's interim rule is team-level only.
- Rows carry a literal `"TBA"` opponent before a matchup is set (cross-country
  meets, tournaments). Stored for the record, flagged `opponentTbd` in meta so
  a roundup can skip them — "Chino at TBA" tells a reader nothing.
- `occurred_at` is a **bare local date**: the API gives a school-day date and a
  wall-clock time with no zone, and inventing one would be a guess.
- `overall_records` and `league_records` come back `0`, so standings are not
  available here. League membership is per-sport and must be read from the
  CIF-SS league directory — never publish a blanket "X plays in league Y".
- robots.txt: standard WordPress disallows, `/wp-json/` **not** disallowed. All
  three serve a byte-identical robots.txt from one platform template. No
  reader-facing terms page exists, so robots.txt is the binding access document
  (same treatment as the SNO student papers) and is tracked in
  `SOURCE_TOS_REGISTRY` for drift.

### usgs-quakes — USGS earthquakes near the Chino Valley

- **Added 2026-09-02** after a M3.4 near Ontario reached every phone in town at
  05:37 PT and this site said nothing: the registry had no seismic source.
- **Method:** USGS FDSN event web service,
  `earthquake.usgs.gov/fdsnws/event/1/query?format=geojson`, radius query around
  the midpoint of the two city centers (33.97, -117.71). Public domain (a US
  Government work), no auth, no key, no registration.
- **No robots.txt at all** (`/robots.txt` 404s, checked 2026-09-02), so unlike
  api.weather.gov this source needs no `skipRobots` justification.
- **Thresholds are measured, not guessed.** Search M2.5+ within 50 km; flag
  `meta.chinoRelevant` within 25 km of either city center, or at M4.0+ any
  distance in the ring. Checked against all 65 M2.0+ events in the ring in the
  year to 2026-09-02: magnitude alone is a bad filter, because the ring's east
  side is the Loma Linda/Redlands swarm 45 km out (eight M2.5+ events, four
  above M3) which is San Bernardino news, not ours. Distance is the signal. All
  four M2.5+ events within 25 km drew 128 or more "Did You Feel It" reports
  (128, 151, 402, 549); not one was noise. Net: ~27 events/yr ingested, ~4/yr
  flagged relevant. The M4.0+ clause never fired in that year and exists so a
  genuinely large quake outside 25 km cannot be dropped by thresholds tuned on
  small ones.
- **County-wide-by-nature, handled like sbcfire-news:** everything in the ring
  is ingested, relevance is flagged in meta, and the daily brief filters on the
  flag. Filtering at ingest would discard the record of a quake the region felt.
- **Magnitudes get revised.** The 2026-09-02 event was pushed to phones as
  M3.36 and settled at M3.2 `status: reviewed` eleven hours later. Titles read
  "Preliminary M x.x ..." until USGS marks the event reviewed, and the 7-day
  query window plus in-place item identity means a revision rewrites the item
  rather than being missed.
- **`place` is nearest-city and never says Chino** ("6 km SE of Ontario, CA").
  Distance from Chino is computed here and presented as ours; USGS's wording is
  quoted verbatim in the parenthetical.
- **Archive noise:** the response embeds a fresh `metadata.generated` epoch on
  every request, so the scraper passes a `stripVolatile` that replaces it with
  a `STRIPPED-BY-CHINO-VALLEY-TODAY` sentinel, following stripCsrfToken's
  precedent that a redaction in the archive must be visible as one. Without the
  stripper an hourly timer would mint 24 identical archive files a day.
- **Link-back depth:** item-level
  (`earthquake.usgs.gov/earthquakes/eventpage/<id>`), a real reader-facing page.
  Strongest tier in the registry, and unlike nws-alerts there is no need for the
  archive-page citation workaround.
- **Reliability guess:** high (federal instrument network, stable documented
  API).

### chinohills-sports — Chino Hills HS athletics (CIF-SS widget)

Chino Hills (school id 104) has no Home Campus site, so it cannot ride the
scraper the other three share. CIF-SS publishes the same data through the
schedule-score widget that cifss.org itself embeds.

- `GET /widget/schedule-score?section_id=1&year=<Y>&sport_id=<S>&school_id=104`
  — server-rendered HTML, plain GET, no session. `<tr id="...">` carries the
  section's own event id, which is item identity; a row without one is dropped
  rather than given a derived id that would churn on any reformatting.
- **One request per sport, all 36, every run.** The widget requires a
  `sport_id` (blank returns nothing), so most responses are an empty table for
  an out-of-season sport. The alternative — inferring the in-season set from
  the three Home Campus schools — was rejected because a wrong inference
  under-covers Chino Hills *silently*. robots.txt is fully open with no
  Crawl-delay, and CIF-SS is a section governing body's infrastructure rather
  than a volunteer host. The sport list is read from the widget's own `<select>`
  so it cannot go stale.
- **Both teams are named, so our side has to be located.** Matched exactly:
  a substring test would also match "Chino Hills Christian" and report their
  result as ours.
- Unlike Home Campus, the widget is not date-windowed, so this carries the
  whole school year (~266 rows) against ~50 per Home Campus school. Harmless —
  selection filters by date either way — but the asymmetry is deliberate and
  worth knowing.
- **A row counts as played only with two whole-number scores.** One alone is
  the section mid-entry, and a non-numeric cell — a forfeit letter, a dash —
  compares as `NaN`, which would be published as a tie. Either way the row is
  still carried, as a fixture rather than a result.
- The **Notes** column is free text and is NOT ingested, exactly as
  `result_remark` is left out of the Home Campus rows.
- Items cite the widget URL for that school and sport: a real page a reader can
  open and re-filter.
- robots.txt: `User-agent: *` with an empty `Disallow:`. No reader-facing terms
  page, so robots.txt is the binding access document, tracked in
  `SOURCE_TOS_REGISTRY`.
- **The response is volatile and uncacheable.** `cache-control: no-cache,
  private`, no `etag`, no `last-modified`, and the markup embeds a fresh
  Laravel `_token` per request — the *only* line that differs between two
  fetches of an unchanged page. Documents are content-addressed, so without
  intervention every sport hashes anew on every run: 36 document rows and 36
  raw-archive files a day, ~2MB, for pages that have not changed. The scraper
  passes `stripVolatile` to `fetchDocument`, which blanks the token before the
  body is hashed and archived; measured across two live runs, the second stores
  zero new documents. `stripVolatile` is general — `chino-news-rss`'s live
  `<lastBuildDate>` has the same problem at one document per run.
- **Sports cannot be batched.** `sport_id=1,13` and `sport_id[]=1&sport_id[]=13`
  both return Football only, silently ignoring the rest. Verified before
  settling on one request per sport: a batched query that quietly drops 34
  sports would have been invisible under-coverage.

### School names printed surname-first

Both athletics sources render a school named after a person as
`"Ayala, Ruben"`, `"King, Martin Luther"`, `"Roosevelt, Eleanor"`. Left alone,
a roundup line reads "Chino Hills def. King, Martin Luther, 3-1" — which looks
like we named a person and reported their score, undoing on its face the
team-level rule that exists so no student is named.

`src/scrapers/school-name.ts` un-inverts these for both sources. Deliberately
narrow: only a tail that looks like a forename (letters, one to three words, no
digits or parentheses) is inverted, because a wrong inversion invents a school
that does not exist — worse than an awkward name left alone. "El Camino (San
Diego Section)" and "Vista Del Lago/Moreno Valley" pass through untouched.

### One sentence for all four schools

`src/scrapers/game-title.ts` builds the clause after the sport, so both sources
say the same thing the same way. Two rules live there rather than in two
copies: the **winner's score leads** even when the loss is ours ("Chino lost to
Colony, 10-8", not 8-10), and a **tie is reported as a result** rather than
dressed up as an upcoming fixture. A row with no recognisable outcome — not yet
played, half-entered, or carrying a result letter outside W/L/T — reads as a
plain "vs"/"at" fixture with no score attached.

## Open questions from PLAN — answers so far

1. **Legistar API enabled for Chino?** YES — confirmed live, built on it.
2. **Where do Chino Planning Commission agendas live?** Legistar exclusively (Agenda Center is dormant: 1 PDF since 2022; PC never listed there).
3. **Does Swagit expose VTT/JSON captions and timestamp deep links?** No structured caption endpoint exists; transcripts are embedded HTML with word-level timestamps. Deep links: YES, `?ts=<seconds>` (server-side verified).
4. **Is CVUSD on BoardDocs/Simbli?** Neither — ParentSquare SmartSites CMS, plain static agenda PDFs (no structured backend). PDF asset host is robots-blocked (policy decision pending on a scoped exception).
5. **ABC report format / city filterability?** Server-rendered HTML DataTables; premises City is a clean exact-match column (hidden from the widget, present in raw HTML). Only the most recent business day is reachable (date selection blocked by robots + Cloudflare query-stripping).
6. **Do CivicPlus RSS feeds include full text?** NO — teaser-only for Newsflash/CivicAlerts (Chino confirmed; Chino Hills same platform). Full text requires detail-page fetch. Calendar feed descriptions are effectively complete.
7. **Correct NWS zone(s)?** CAZ048 for both cities (same zone, valley + hills; PLAN's CAZ560 guess wrong).

## Prior art

Full writeup: `reports/notes/prior-art.md` (per-repo findings, licenses, task mapping). Summary of what was used:

- **biglocalnews/civic-scraper** (Apache-2.0) — CivicPlus Agenda Center URL patterns (`/AgendaCenter/ViewFile/Agenda/_MMDDYYYY-<id>`, date-in-anchor-name parsing) ported into Tasks 0.2/0.4.
- **opencivicdata/python-legistar-scraper** (BSD-3) — Legistar Web API pagination/$filter conventions informed Task 0.1 (API branch).
- **CouncilDataProject/cdp-scrapers** (MPL-2.0) — event/minutes/votes JSON shape informed our items/meta layout. **Verdict: do NOT run a CDP instance** — cdp_backend hard-requires GCP (Firestore/Cloud Functions/Pulumi); incompatible with the cheap-VPS constraint.
- **City-Bureau/city-scrapers** (MIT) — meeting-spec comparison. **Schema verdict: keep our documents/items split** (more granular, provenance-first). Adopted recommendations: add nullable `documents.location` and `documents.event_key` before Phase 1 freeze; cancelled-meeting status can live in meta for now.
- **CityMeetings.nyc** (not OSS; talks/writeups) — chapterization + proper-name-error handling patterns recorded for Phase 1 Gate 1c (proper-name whitelist) design.

Contribution targets (post-POC, per PLAN): the Swagit transcript extractor (no maintained OSS equivalent exists — ours documents the endpoint landscape) and the gating layer as a standalone pattern/package.
