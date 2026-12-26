---
name: meeting-recaps
description: Weekly meeting-recap pass on the droplet - pull the meeting transcripts the droplet is blocked from fetching, find meetings that are ready and have no recap yet, generate the recaps through the gated pipeline, then walk Rex through what to review (held drafts, gate failures, judge findings) and apply his approve/reject decisions and rebuild the site. Use when asked to run recaps, do the recap pass, or when the Friday "CVT: run meeting recaps" reminder fires.
---

# Meeting recaps: generate and review

Recaps (`src/pipeline/recap.ts`) have no timer. This skill is the weekly
manual pass. Friday is the target day, so what publishes lands in Monday's
podcast, which reviews posts published the week before.

Everything except the transcript recording (step 2) runs on the droplet,
against production data:

```bash
H=root@24.199.115.162
R=/srv/chino-valley-today
DB="sqlite3 -readonly $R/data/cvtoday.db"
```

Read with `sqlite3 -readonly`. Write only through `npm run recap` and the
admin endpoints below. Those move the post file and the DB row together.
Never `UPDATE posts` by hand.

## 1. Minutes first

Don't ask Rex whether minutes are waiting. Check:

```bash
ssh $H "cd $R && sudo -u cvtoday npm run -s recap" | grep chinohills-swagit
find ~/Downloads -maxdepth 1 \( -iname '*.pdf' -o -iname '*.txt' \) -mtime -60 -print
```

Any Chino Hills target from the last 60 days with `minutesItems: 0` that
is more than 2 weeks old is probably missing minutes. The City approves
minutes at the next meeting and then posts them. Also look for minutes
files that were downloaded but not staged yet. If either check finds
something, list the gaps and offer to run the `chinohills-minutes` skill.
A capture in Chrome needs Rex watching, so ask him to confirm before
starting it. If he declines, carry on.

While `chino-legistar` is paused (`PAUSED_SOURCES` in
`src/pipeline/source-health.ts`), Chino targets get no agenda items or votes
from the API. List Chino meetings from the last 45 days with
`agendaItems: 0`, and offer to download their agendas and minutes from
chino.legistar.com in Chrome (or Rex saves them). Then run the
`chino-legistar-drop` skill, which says how. Never fetch from Legistar with a
script.

## 2. Pull transcripts

YouTube (bot check) and Swagit (HTTP 403) block the droplet's IP, so no timer
runs these scrapers and this pull is the only way meetings get a transcript. Record
the three transcript scrapers on this Mac, then replay the recording on the
droplet (`src/replay.ts`). A temp DB and raw root keep the local
`data/` untouched and force a full fetch, because a local DB that already
holds a video would skip downloading it and record nothing.

```bash
cd /Users/rexl/Projects/chino-valley-today
T=$(mktemp -d); REC=$T/rec
for k in chinohills-swagit chino-youtube-captions youtube-captions; do
  CVT_DB=$T/rec.db CVT_RAW_ROOT=$T CVT_RECORD_DIR=$REC node src/run-one.ts $k | grep -E '^=== |^counts'
done
rsync -a --delete $REC/ $H:$R/data/incoming/replay/
ssh $H "chown -R cvtoday:cvtoday $R/data/incoming/replay"
for k in chinohills-swagit chino-youtube-captions youtube-captions; do
  ssh $H "cd $R && sudo -u cvtoday CVT_REPLAY_DIR=data/incoming/replay node src/run-one.ts $k" | grep -E '^=== |^counts'
done
rm -rf $T
```

The replay counts should match the recording's `itemsSeen`, and on the
droplet `itemsNew` is how many were actually new. A record-side failure
means the source is down from here too: report it and carry on without
that source. **Never put `CVT_REPLAY_DIR` in the droplet's `.env`.** It
would replay a stale recording as if it were a fresh scrape. `/health` reads
`sources=degraded` if this pull is missed for 8 days.

Coverage is what the scrapers pick, not a backfill: Swagit takes the newest
Chino Hills meeting with a transcript, Chino YouTube the two newest
meetings, CVUSD the newest board meeting. A meeting that falls out of that
window between passes stays without a transcript. Say so when a candidate
in step 3 is missing one.

## 3. Find what is ready

```bash
ssh $H "cd $R && sudo -u cvtoday npm run -s recap"
ssh $H "$DB \"SELECT slug, status, meeting_date FROM posts WHERE post_type='meeting_recap' ORDER BY meeting_date\""
```

A target's recap slug is `<date>-<bodyName lowercased, non-alphanumerics -> '-'>-recap`
(for example, `Chino Hills City Council Regular` on 2026-08-11 becomes
`2026-08-11-chino-hills-city-council-regular-recap`). A target is a
**candidate** when all of these hold:

- no post with that slug exists, in any status. `rejected` counts: someone decided.
  A published recap is final: `npm run recap` skips its slug, and EDITORIAL.md
  allows only visible corrections. Before saying one is missing an agenda or
  minutes, read its `sources:` list. The target counts can be wrong (a body-name
  mismatch once showed 0 minutes for a meeting whose recap cites them).
- it has a record of what happened: `transcriptSegments > 0`, `votes > 0`, or
  `minutesItems > 0`. Agenda-only targets say only what was scheduled, so
  skip them and say so.
- `meeting_date` is within the last 45 days, unless Rex asks to backfill.

`https://chinovalley.today/health` carries the same rule as plain counts
(`recaps_ready`, `recaps_held`, `recaps_waiting`, as of the last build), which
is what the Friday reminder reads. This step is still the authority: it sees
transcripts pulled in step 2, which the last build did not.

Show Rex a table: target, body, date, counts. Also list the skipped
agenda-only targets from the window. That list shows whether transcripts or
minutes are lagging, which is worth knowing even when nothing gets recapped.
**Ask which targets to run.** A clean pass auto-publishes, and every run
spends LLM calls.

## 4. Generate

Run the chosen targets one at a time. Each run takes several minutes, since
the generator and judge each have a 10-minute retry budget. Use
`run_in_background` and wait for the notification instead of polling:

```bash
ssh $H "cd $R && sudo -u cvtoday npm run -s recap -- <targetKey>"
```

The last line gives the outcome: `PUBLISHED (auto, clean pass)` or held. A
non-zero exit that is not a hold (LLM outage, timeout) gets reported as a
failure. Leave that target for the next pass, because no post was created.

## 5. Prompt Rex on what to review

Pull every held recap, including ones from earlier passes that nobody
reviewed:

```bash
ssh $H "$DB -json \"SELECT slug, tier, held_reason, gates, judge, file_path FROM posts WHERE post_type='meeting_recap' AND status='held'\""
ssh $H "cat $R/<file_path>"   # the draft itself
```

For each held draft, give Rex a short brief, not the raw JSON:

- **Why it was held:** `held_reason` in one line.
- **Gate 1 failures:** each `gates.failures[]` as gate, detail, and the
  `excerpt`, quoted with its line from the draft. Say what the gate caught.
  Examples: a `proper_names` failure on "Adoption of Resolution" is a
  Title-Case agenda phrase, not a person. An ASR-garbled name is a real
  problem.
- **Judge findings** (if `judge` is non-null): each claim with verdict
  `unsupported` or `distorted`, with its `reason` and `source_url`, plus any
  `flags` that are true and the `reasons`.
- **What to check:** 1 to 3 concrete things to verify before approving, each
  pointing at the source URL. Say whether each failure is a false alarm or a
  real error in the draft, and why.
- **Tier C:** if `tier` is `C`, say so first. It names private individuals
  and needs the EDITORIAL.md acknowledgment to approve.

Then ask for a decision on each: **approve**, **fix and approve**, **reject**,
or **leave held**.

**Fix and approve** is the usual answer when the findings are wording or
citation problems in an otherwise sound draft: a paraphrase that drifts from
the transcript, a link a few seconds off, "voted on an ordinance" when it was
only introduced. Edit the held file in place on the droplet, then approve as
usual:

```bash
F=$R/content/held/<slug>.md
ssh $H "cp -p $F /root/<slug>.orig.md && sudo -u cvtoday sed -i -e 's|<old>|<new>|' $F && diff /root/<slug>.orig.md $F"
```

The `posts` row stores no copy or hash of the body, so editing the file
in place cannot desync it. The rule against `UPDATE posts` still holds. Keep
edits small. Every changed claim must still cite a URL from the draft's
`sources:` list, and quoted words must match the source exactly. Show Rex the
diff before approving, because the edited text is not re-gated.

Also check the headings. They come from agenda item titles, which the agenda
scrapers sometimes truncate (`...irrigation on nonfunctional`). Complete them
from the agenda PDF that the draft cites.

Reject only when the draft is wrong at its core. A rejected slug blocks a
re-run, so note the target for a manual fix.

For recaps that auto-published this pass, list them with their URLs
(`https://chinovalley.today/posts/<slug>/`) and suggest a 2-minute skim of
each. Nothing blocks, but a clean pass is still unreviewed by a person.

## 6. Apply decisions

Only what Rex decided, one post at a time. The admin server listens on the
droplet's loopback, so call it from there:

```bash
A="curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H 'Origin: http://127.0.0.1:8788'"
ssh $H "$A http://127.0.0.1:8788/posts/<slug>/approve"
ssh $H "$A http://127.0.0.1:8788/posts/<slug>/reject"
```

The `Origin` header is required. The dashboard's `csrf()` middleware returns
403 on a form POST without a matching one.

`303` means done. For a Tier C approve, add `-d ack=1`, and only after Rex has
explicitly given the acknowledgment for that post. Anything other than `303`
is an error: show the body (drop `-o /dev/null`) and stop.

Rex can do the same in the dashboard instead:
`ssh -N -L 8788:127.0.0.1:8788 root@24.199.115.162`, then open
http://127.0.0.1:8788.

## 7. Rebuild and report

If anything published (auto or approved):

```bash
ssh $H "cd $R && sudo -u cvtoday bash scripts/deploy.sh local"
```

Report: recapped, auto-published, approved, rejected, left held, and the
agenda-only meetings still waiting on a transcript, votes, or minutes.
