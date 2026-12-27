---
name: chino-legistar-drop
description: Download (via Claude in Chrome) or stage hand-saved City of Chino agendas and minutes (PDFs from chino.legistar.com) into the pipeline, since there is no Legistar Web API access - find the downloads, identify body and date from the text, rename to the drop name, test-parse, ship to the droplet, and ingest. Use when asked to ingest Chino agendas or minutes, or when the meeting-recaps pass shows a Chino meeting with only a transcript.
---

# Chino agendas and minutes: stage and ingest

`chino-legistar` reads the Legistar Web API, which refuses non-browser
clients, and the City has no automated access to offer. So a meeting's agenda
or minutes PDF is downloaded from chino.legistar.com in a browser, and this
skill carries the file the rest of the way:
`src/scrapers/chino-legistar-drop.ts` ingests it from a drop directory.

## How to download

Rex may save the PDFs himself, or Claude may download them by driving his
Chrome (Claude in Chrome): at human pace, one document at a time, only the
meetings the recap pass needs. On https://chino.legistar.com/Calendar.aspx,
set the date range (for example "Last Month"), click **Search Calendar**, and
take the Agenda or Minutes link from the meeting's row. Save each as a Blob
download into `~/Downloads`, after checking it starts with `%PDF-`.

**Never fetch from `*.legistar.com` with a script** (curl, fetch, the
pipeline), and never work around a block page or bot check in Chrome. If one
appears, stop and hand the download back to Rex.

Some minutes are scans with no text layer, and the drop parser reads text
only. If `inspect-chino-drop.ts` shows nothing but page markers, run
`ocrmypdf` on the file before staging it.

## What to download

For each Chino meeting the recap pass needs, on
https://chino.legistar.com/Calendar.aspx:

- **Agenda**: the meeting row's "Agenda" link (a PDF).
- **Minutes**: the "Minutes" link, once it shows. Chino approves minutes at the
  next regular meeting, so they appear about two weeks later. Minutes are the
  record of what was decided, so a meeting with minutes recaps better than one
  with only an agenda.

Skip a meeting `chino-legistar` already holds, or its items appear twice:

```bash
ssh root@24.199.115.162 "sqlite3 -readonly /srv/chino-valley-today/data/cvtoday.db \"SELECT substr(i.occurred_at,1,10) d, count(*) FROM items i JOIN documents doc ON doc.id=i.document_id JOIN sources s ON s.id=doc.source_id WHERE s.key='chino-legistar' AND i.item_type='agenda_item' GROUP BY d ORDER BY d DESC LIMIT 8\""
```

## Steps

### 1. Find and inspect the downloads

```bash
cd /Users/rexl/Projects/chino-valley-today
find ~/Downloads -maxdepth 1 -iname '*.pdf' -mtime -1 -print
node scripts/inspect-chino-drop.ts <file> [<file> ...]
```

One JSON line per file: `kind` (agenda or minutes), `body`, `date` (the first
date in the document, which is its masthead), `items`, and `suggested`. It
reads the text, not Legistar's download name. A `null` field means it could not
tell. Read `firstLines` and ask Rex rather than guess. Body slugs are the keys
of `BODIES` in the scraper.

### 2. Test-parse

```bash
T=$(mktemp -d); mkdir $T/drop
cp '<file>' "$T/drop/<suggested>"   # once per file
CVT_DB=$T/t.db CVT_RAW_ROOT=$T CVT_CHINO_DROP_DIR=$T/drop node src/run-one.ts chino-legistar-drop | grep -E '^=== |^counts|^  - '
sqlite3 $T/t.db "SELECT item_type, json_extract(meta,'$.agendaNumber'), title FROM items ORDER BY id"
rm -rf $T
```

Check the item titles against the PDF. A minutes file may number or lay out
items differently from an agenda. If items are missing or run together, stop
and fix the splitter (`extractNumberedItems`) on a branch rather than ingest a
bad parse. Ingest cannot be undone by re-dropping: the same bytes are
skipped by hash, and a renamed or re-parsed copy adds rows beside the old ones
rather than replacing them. Fixing a bad ingest means deleting its rows on the
droplet, which needs Rex's go-ahead. Get it right before step 4.

### 3. Confirm with Rex

Show `original -> suggested`, the item count, and anything odd. **Wait for a
yes.** A mis-named file files a record under the wrong meeting, and nothing
downstream will flag it.

### 4. Stage, ship, ingest

```bash
mkdir -p data/incoming/chino-legistar
cp '<original>' 'data/incoming/chino-legistar/<suggested>'
H=root@24.199.115.162; R=/srv/chino-valley-today
ssh $H "mkdir -p $R/data/incoming/chino-legistar"
rsync -a data/incoming/chino-legistar/ $H:$R/data/incoming/chino-legistar/
ssh $H "chown -R cvtoday:cvtoday $R/data/incoming"
ssh $H "cd $R && sudo -u cvtoday npm run -s one chino-legistar-drop"
```

A non-zero exit means files were rejected; the error names each one. The
common one is `refusing to file it under the wrong meeting`: the filename date
differs from the document's masthead date. Fix the name and re-run. Good files
in the same run are ingested regardless.

### 5. Report and hand off

Say how many files were archived, how many items each produced, and anything
rejected. Then a dropped meeting is a recap target like any other:
`chino-legistar:<date>` in `npm run -s recap` on the droplet, with
`agendaItems` and `minutesItems` counts. Continue with the meeting-recaps skill.

Dropped items link to the Legistar calendar page, not to the meeting itself,
since the meeting's own page address is not in the PDF.
