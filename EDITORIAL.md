# EDITORIAL.md — editorial rules for Chino Valley Today

These rules bind every publishing path, human or automated. The pipeline
enforces what it can (tiers, gates, validators); the rest binds the human
reviewer. Changes to this file are editorial decisions — date them.

## Provenance

- Every published claim links to a primary source: agenda item permalink, PDF
  page, video timestamp, news-release permalink, alert URL. No source, no claim.
- In the weekly podcast, a host may ask a short question or react without a
  citation, because neither states a fact. An uncited line may not contain a
  number, a name or a claim, may not joke about a crime, a loss or a contested
  item, and is checked by the judge like the rest of the script.
  (Decided 2026-12-28.)
- Source links are provided everywhere but are not a safety mechanism: a wrong
  claim harms someone whether or not it cites its source. That is what the
  gates are for.
- Generated recaps are summaries of the public record, NEVER "minutes."
  Official minutes are a legal record adopted by the body. Label accordingly.

### Archive-backed citations (decided 2026-08-25)

Some sources publish a link a reader cannot use. An NWS alert's permanent URL
serves raw CAP JSON and there is no per-alert human page to point at instead;
an ABC licence report page serves whatever report is newest, so the records a
post describes are gone by the time anyone follows the link. For those, the
citation is `/source/<sha256>/` — our own dated copy of the exact bytes the
post was built from, rendered for a person.

- **The mirror is never the authority.** Every archive page carries the fetch
  time and links the issuing body's live page above everything else, and says
  in plain words that what it shows may have been superseded, extended or
  cancelled. A stale copy of safety text presented as current is the same
  failure as an expired alert rendered as active, one layer down.
- **The stamp still names the issuing body**, not us. A provenance stamp
  reading `chinovalley.today` would claim we are our own source.
- **Reproducing the document in full is the point, and it has a limit.** NWS
  alerts are US government work and not copyrightable, so the page carries the
  alert entire. This licenses nothing for secondary press, whose 1–2 sentence
  limit above is copyright and holds regardless.
- **A statewide document is mirrored as an extract, disclosed as one.** ABC
  licence reports are statewide — 410 rows across 183 cities in the
  2026-08-12 report, two of them in Chino. The archive page renders the rows
  whose premises city we cover, states how many of how many it is showing, and
  links the full report. Copyright does not require this; scope does. Standing
  up a permanent, self-hosted, second copy of 408 unrelated licensees is not
  what citing two rows requires, and this is a two-city publication.
- **Two columns of a mirrored licence row are never rendered:** the licensee's
  mailing address and the escrow agent's address. A mailing address is
  frequently a sole proprietor's home, the escrow line is a third party's
  address, and neither backs any claim published here. The state publishes
  both; that makes them public, not ours to re-host. The page names what it
  leaves out, so the omission is disclosed rather than silent.
- **Backfilling an already-published post's citation is a content edit** and
  gets the visible-correction treatment below, like any other. New posts cite
  the new route immediately; old ones are a separate, deliberate decision.

## Tiers (binding routing rules)

- **Tier A — auto-publish, zero LLM:** deterministic template rendering of
  structured data (alerts, meeting previews quoting agenda titles verbatim,
  license-event listings, headline+link digests, calendar items). Maximize
  what fits here; a template that quotes verbatim with links cannot hallucinate.
- **Tier B — auto-publish only on clean machine pass:** LLM-generated recaps
  and tracker narratives. Must pass Gate 1 (deterministic validators: citation
  coverage, numeric consistency, proper-name whitelist) AND Gate 2 (LLM judge,
  structured verdict). Any flag → held. The judge was required to be from a
  different model family than the generator until 2026-11-02, when both moved
  to Claude (Sonnet generates, Opus judges); the backup judge stays
  cross-family.
- **Tier C — human always, judge cannot override:** crime items naming private
  individuals, anything involving minors, personnel or legal allegations,
  corrections, and anything the judge flags private_individual. Publish
  requires an explicit per-item acknowledgment. No exceptions — except the one
  carved out below for agency alert channels (amended 2026-08-17).
- **Audit:** weekly human review of a 10–15% ISO-week-seeded sample of
  auto-published Tier B. Two substantive misses in a rolling month → the post
  type is demoted to held-by-default until gates are tightened.

## Private persons

- Never auto-publish the name of a private individual. Elected officials,
  senior public employees acting in their official capacity, and business
  principals in the context of their license/application are public-role
  exceptions — but crime/allegation contexts are Tier C regardless of role.
- Minors: never named, never described identifiably, Tier C always — even if
  a source document names them (sheriff/coroner releases do).
- Coroner and sheriff release bodies are stored verbatim in the database
  (faithful archive); publication is where these rules bite.

## Contested school-district items

- No characterization of contested CVUSD items: votes, direct quotes (with
  timestamps), and links only. The recap may state what was decided and who
  voted how; it may not describe motives, tone, or sides beyond quoted words.

## Images embedded in subscribed email (decided 2026-12-11)

- A newsletter delivered to our subscribed mailbox may have its embedded
  images fetched, as a mail client does to render it, even when the image
  host's robots.txt disallows crawlers. robots.txt governs crawling; loading
  the images of a message we were sent is reading that message.
- Scope: only image URLs embedded in such a message, on a host the scraper
  allow-lists. Never links, tracking pixels, or click-tracking URLs, and
  never any other page on that host.
- First use: `cym-newsletter-mail` (Chino Youth Museum flyers on
  mcusercontent.com). Anything read from those images by an LLM is held for
  human approval before it publishes (calendar items stay zero-LLM).

## Secondary press (decided 2026-08-17)

- The boundary for secondary press is the same as for every other source:
  robots.txt read mechanically against our own honest User-Agent, plus any
  binding platform ToS.
- A secondary-press item (The Champion, Daily Bulletin, regional TV, and all
  others) may carry a 1–2 sentence attributed summary, under these conditions:
  - Fetching is governed by mechanical robots.txt compliance and binding ToS.
    Prefer the outlet's feed where one exists; article fetches are polite
    (conditional GET, long intervals, cached, honest UA with contact email).
  - Summaries are short and in our own words — 1–2 sentences. No substantial
    excerpting or reproduction of the article. That limit is **copyright**,
    not scraping policy, and it holds regardless of what robots.txt permits.
  - Verbatim feed-provided title/description renders as Tier A. Any
    LLM-written summary is Tier B and passes the full gate path.
  - Every item names the outlet and links the article. The provenance stamp
    (violet) is reserved for primary records and never applied to a
    secondary-press link — attribution and provenance are different claims.
- We still cover the record, not the coverage: "headlines elsewhere" is a
  pointer service to readers. A fact reported by another outlet is never
  restated as our own claim.

## Sports and student-athletes (interim rule, 2026-08-17)

- Sports coverage is **team-level only**: scores, standings, records, and
  schedules from official sources (CIF-SS, school athletics sites). No
  student-athlete is named or identifiably described, including from official
  releases — the minors rule takes precedence until an explicit carve-out is
  decided (open decision recorded in PRODUCT.md).

## Student press and broadcast feeds (decided 2026-08-19)

**Operator decision.** Student newspapers join secondary press: residents are
interested in this coverage, and carrying it gives young journalists exposure.
High school and college papers qualify; middle school and below stay out of
scope entirely. Ingested under the same headlines-elsewhere rules as every
other outlet — verbatim title, link, and a sentence-bounded teaser; all policy
filters apply per item.

- **The minors guard does not include "high school"** (operator directive, same
  day). A school's name or context is not identification of a minor, and with
  student press ingested every item would have tripped it. What still binds,
  unchanged: juvenile/teen/child/boy/girl vocabulary, ages under 18, and the
  unvetted-private-person guard — including on the Nixle release path, which
  shares the same guard. "Middle school" and "elementary" stay in the vocabulary.
- **Team categories are not minors; capitalized phrases are not names**
  (operator decision, 2026-09-10). "Girls flag football" or "boys soccer team"
  is a team-level result the sports rule already allows, so the minors guard
  scrubs "girls"/"boys" when a sport or "team" follows; the bare word still
  binds, as does "girls volleyball player". The private-person guard no
  longer fails closed on "On Friday", "Club Rush", "UCLA Bruins" or "Mission
  College Prep": a run that opens with function words is trimmed, a word no
  one is named with (weekdays, org/venue/team/sport nouns) makes the run a
  phrase, and a three-letter-plus acronym beside a title-case word is an
  organisation. Real names ("Jane Doe", "A. B. Smith", "Mark Field",
  "Jane May Doe", "AJ Smith") still fail closed.
- **Locality.** The high school papers (Quest News/Don Lugo, Bulldog
  Times/Ayala) are inherently local — their masthead is a Chino Valley school,
  so items carry `meta.city` at ingest. The Breeze (Chaffey College,
  Rancho Cucamonga-based) is not: only items that textually anchor to Chino or
  Chino Hills surface.
- **Weekly-drop cap.** Student papers publish in batches; each is capped at 2
  headlines per brief so a publication day cannot crowd out professional outlets.
- **Broadcast feeds.** NBC4 Los Angeles is ingested from its robots-allowed RSS
  URL, filtered at ingest to items mentioning Chino or Chino Hills.
  NBCUniversal's ToS (reviewed 2026-08-19) restricts neither automated feed
  access nor headline link-back. Expect low volume: NBC4's Chino coverage skews
  crime and accidents, which the policy filter excludes by design.
- **KTLA is rejected on ToS, not robots.** Its main feed is mechanically
  fetchable, but Nexstar's Terms of Use prohibit any "data gathering or data
  extraction practices for any purpose" — same class as the Nixle scraping
  prohibition. Do not revisit without a change in their terms.
- **The Champion is stopped on the same rule (decided 2026-08-26).** Its Terms
  of Service prohibit republishing "any portion of the Content", incorporating
  it "in any database, compilation, archive or cache", scraping it "without
  permission", and "any data mining, data gathering or extraction method". The
  scraper did all four: sitemap discovery, article fetches, a content-addressed
  copy of every page, and headline plus teaser stored as rows.
  - **This was not a drift.** The non-volatile terms digest is identical to the
    2026-03-11 archived copy, so the clause was there when the source was
    approved on 2026-08-18 with the note "permits automated title and short
    teaser link-back". The approval missed it. Applying the KTLA rule to KTLA
    and not to the Champion was the project judging two outlets by one standard
    and one rule.
  - **"We only link, we do not republish" does not answer it.** Three of the
    four prohibitions are about access and storage, not publication: even
    publishing nothing, fetching the pages is the prohibited act. Nor does
    deleting the cache — that clears one clause and leaves scraping and data
    gathering untouched.
  - The one thing the terms do grant is linking, revocable on request.
  - **A written permission request is with the Publisher**, which is the
    channel their terms require ("Your request must be made in writing. No
    phone calls please."). If permission arrives, record it here with the date
    and the form it took, and re-register the scraper. Until then the source is
    out of `src/scrapers/registry.ts` and out of the press group, so nothing
    can invoke it.
- **NBC4 is held on the same rule (2026-11-06).** The 2026-08-19 review above
  read NBCUniversal's corporate terms. The station's own terms of service prohibit
  robots and any tool used to "access, acquire, copy, monitor, scrape or aggregate
  Content". Held pending an operator decision; no NBC4 item was ever stored.
- **SBC Sentinel and IE Voice join secondary press (operator decision,
  2026-11-06)** under the same headlines-elsewhere rules. Neither publishes terms
  of use that we could find, so robots.txt is the tracked access document.
- **Candidates on a local ballot count as public figures (2026-11-06)**, so a
  headline naming one is not dropped by the private-person guard. Registrar
  results are primary record, shown verbatim and labeled unofficial until certified.
- **The Daily Bulletin was stopped on the same rule (2026-09-26, #77) and
  resumed 2026-10-09 on written permission.** MediaNews Group's Terms of Use
  §3.1(iii) prohibit automated collection "without written permission", and
  §3.1(iv) separately prohibits using content for "retrieval augmented
  generation, grounding" of AI systems without express prior written consent.
  - **Permission received 2026-10-09, by email** from Toni Sciacqua (SCNG):
    "You have permission to link to our headlines and excerpts, but we don't
    provide feeds or paywall exceptions." The request went to
    `termsofuse@medianewsgroup.com`. Scraper re-registered, back in the press
    group, `enabled` in `src/gates/tos-config.ts`.
  - **Scope.** Headlines and excerpts, linked back. Not a feed, not a paywall
    bypass: never fetch past a paywall, never store full text.
  - **Open: §3.1(iv).** The reply does not mention the AI clause. Daily
    Bulletin items are currently eligible for brief and podcast generation like
    any other press item. If that is not acceptable, a follow-up to Ms.
    Sciacqua should ask directly; until answered, treat this as unresolved.
  - **Terms check (2026-11-06).** The terms page's bytes change weekly because
    a stats script is named for the week, so this source compares the terms
    text and links against the version last read in full. A difference there
    still holds it. Every other source still holds on any byte change.

## Agency alert channels (decided 2026-08-17, amended 2026-08-18)

**Operator decision.** Press releases received through a subscribed agency
notification channel (today: the Sheriff's Nixle channels) auto-publish without
the per-item acknowledgment Tier C otherwise requires. **What publishes is the
agency's own headline and a link to its page. The release body is never
rendered** — the same shape the daily brief uses for fire and safety.

Two reasons the body never renders, both found in the first real Chino Hills
release and both still live hazards:

- Bodies carry `SUSPECT1: <name>, Age <n>, <city> Resident` lines, plus victims
  and witnesses. A headline names nobody, and a reader who wants the detail
  follows the department's own link. We point at the record instead of
  rehosting it.
- Every message ends with a per-recipient account link containing the
  subscription id, our mailbox address and an auth token
  (`/settings/subscription/<id>/<email>/<token>/`). Rendering bodies verbatim
  would publish a live credential.

- **What this overrides:** the Tier C "human always … no exceptions" clause,
  for this source class only. Tier C is unchanged for every other source, and
  items are still stored with `meta.tier = "C"` — the carve-out is about
  publication, not classification.
- **What still binds, enforced deterministically before publication:**
  - **Minors.** Any release whose text indicates a minor is involved is HELD,
    never auto-published. The minors rule under "Private persons" is a separate
    and stronger prohibition; it holds even when the source document names them.
  - **Geography.** Only releases flagged `chinoRelevant` publish. A Nixle
    subscription delivers every agency channel covering the area, so
    county-wide releases about other cities are archived, not published.
  - **Headline and link only.** No LLM touches these; the agency's own title
    renders verbatim above a link to its page, so these render Tier A.
    Residual risk recorded honestly: an agency headline *could* name someone,
    since nothing but convention stops it. Bodies are where names actually
    live, and those no longer reach the site at all.
- **Risk accepted by the operator:** these releases name arrested and suspected
  individuals, some of whom will never be charged or convicted, and those names
  publish without human review. The corrections policy below applies, and a
  correction here counts as an audit miss like any other.

## Source channels (decision 2026-08-12, amended 2026-09-19)

- Agency-operated notification channels (e.g. the Sheriff's Nixle channel)
  are primary sources. Ingestion must respect the platform's terms: Nixle is
  ingested via email subscription (its intended delivery), never page
  scraping. Cited URL = the nixle.us permalink in the message.
- User-generated platforms (Facebook, Nextdoor) remain excluded as sources.
  Local creators' TikTok posts are not a source either; they are featured as
  attribution under "Local creators" below.
- **Commercial venues are sourced from the event's organizer, not the venue's
  own site, where the venue's terms prohibit automated access (amended
  2026-09-19).** The Shops at Chino Hills was probed on 2026-09-19 and
  rejected: its Terms of Use prohibit using "spiders, robots, data mining
  techniques or other automated devices or programs to catalog, download or
  otherwise reproduce, store or distribute content available on the Site", and
  separately grant use of the content for "personal, educational,
  noncommercial use only". Same rule as KTLA and the Champion, reached the
  same way — the terms decide it, not robots.txt, and the site has no
  robots.txt at all. The loss is smaller than it looks: a mall is a venue, and
  the Wine Walk, the Moon Festival and the farmers market each have an
  organizer who publishes the event themselves. Prefer the organizer anyway,
  terms aside — the organizer is the party who can correct the record.
  Reasoning and the full probe in `reports/notes/shoppes-events.md`.

## Local creators (operator decision, 2026-11-07)

**Operator decision.** Residents who post videos about the Chino Valley are
worth pointing readers to, so the site features hand-picked TikTok posts on
`/creators/` and in the daily brief. This is a pointer service, like headlines
elsewhere, and it does not reopen user-generated platforms as sources.

- **Attribution, never provenance.** A creator post supports no claim on the
  site. Its URL never joins `sources[]`, it never wears the violet stamp, and
  nothing a creator says is restated as ours.
- **Nothing is scraped.** The operator pastes a link into the dashboard, or
  sends it from their phone's share sheet (deploy/README.md, "Phone share
  shortcut"). The only contact with
  TikTok on either path is following a share short link's
  redirect header. TikTok's terms prohibit automated collection, and the same
  rule that rejected KTLA applies here.
- **A person reviews every post before it publishes.** Adding a post requires
  the dashboard acknowledgment, enforced server-side: the operator watched the
  video, no child is its focus or identifiable in it, and no private person is
  featured in a way they would object to. The minors rule under "Private
  persons" governs; when in doubt, skip the post. A vision model may later be
  used to flag a post for a closer look, but never to clear one. **Sharing
  from the phone is that acknowledgment** (operator decision, 2026-11-13): the
  operator shares a video while watching it, so a share publishes at once. A
  share never brings back a rejected or removed video, or a removed creator.
- **The words are ours.** Each post carries a one-line description written by
  the operator (200 characters at most), never the creator's caption, and no
  thumbnail or video is copied or hosted. A phone share carries the fixed line
  "A video from @handle." The caption is not available without scraping. The
  operator can rewrite any featured post's line in the dashboard; the site
  carries the new line from the next rebuild.
- **Consent.** Linking a public post does not need the creator's permission,
  but a profile on `/creators/` does: only creators who agreed are listed, with
  the date and how. A creator who asks to be removed, or to have a post
  removed, is taken down at the next rebuild, including from any daily brief
  that already carried the post. Removing a creator removes all of their
  posts.
- **Embedding (amended 2026-11-28, operator decision).** The card is our own
  markup, with a plain link back to TikTok, around TikTok's own player. The
  player is embedded, lazy-loaded and never started for the reader: it plays
  when they press play inside it. Because the player sets TikTok's cookies as
  it loads, each section of cards says so once, and the privacy page says
  which pages carry one. Before this date the player loaded only on a press
  and every card carried the notice. The site's CSP admits
  `https://www.tiktok.com` in `frame-src` and nothing else.
- **Creators can connect their own accounts (amended 2026-11-12).** A
  creator who connects through TikTok Login Kit at `/connect/tiktok` is
  consenting to be featured: the page says so before they connect, and the
  dashboard records it as consent dated that day. Once a day we read their
  public video list through the Display API, and posts carrying an exact
  `#chino`, `#chinohills` or `#chinovalley` hashtag arrive queued
  (`origin = 'api'`) for the same approval and acknowledgment as a pasted
  link. The caption is read only to match the hashtag and is never stored;
  the description is still ours. Tokens are encrypted at rest, and the
  connection is deleted when the creator revokes it in TikTok, it lapses, or
  they are removed in the dashboard. TikTok support (2026-11-11) said this
  flow "may be possible" and that it gives no written approval; app review
  is the decision. Only an account's own posts are readable: there is no
  sanctioned way to read likes or reposts, so the site account's re-shares
  are still pasted by hand.

## Corrections

- Corrections are visible: strikethrough + dated correction note on the post.
  Never silent edits. Substantive corrections get a note in the next digest.
- The corrections address is `corrections@chinovalley.today` (decided
  2026-08-17, routed to the operator by Cloudflare Email Routing).
- Every post footer: "Generated from public records with automated review;
  see sources linked above. Corrections: see About page." The footer points at
  the About page rather than carrying the address inline, deliberately: the
  address can then change without editing a single published post, which this
  document forbids doing silently. The About page is where the address is
  published.
- A correction to a Tier B post counts as an audit miss for gate-tightening.
