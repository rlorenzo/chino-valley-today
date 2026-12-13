// Module paths are relative to src/ (run-one.ts / run-poc.ts import from there).
// A missing file is reported as "not implemented" by the runner, not a crash.
export const SCRAPERS: Record<string, string> = {
	"chino-legistar": "./scrapers/chino-legistar.ts",
	"chino-agendacenter": "./scrapers/chino-agendacenter.ts",
	"chino-news-rss": "./scrapers/chino-news-rss.ts",
	"chinohills-agendas": "./scrapers/chinohills-agendas.ts",
	"chinohills-news-rss": "./scrapers/chinohills-news-rss.ts",
	"chinohills-swagit": "./scrapers/chinohills-swagit.ts",
	"cvusd-board": "./scrapers/cvusd-board.ts",
	"youtube-captions": "./scrapers/youtube-captions.ts",
	"chino-youtube-captions": "./scrapers/chino-youtube.ts",
	"nws-alerts": "./scrapers/nws-alerts.ts",
	"abc-licenses": "./scrapers/abc-licenses.ts",
	"sbsheriff-news": "./scrapers/sbsheriff-news.ts",
	"sbsheriff-nixle-mail": "./scrapers/sbsheriff-nixle-mail.ts",
	"cym-newsletter-mail": "./scrapers/cym-newsletter-mail.ts",
	// Phase 4 Task 4.1 (daily-brief redirection, 2026-08-17)
	"nws-forecast": "./scrapers/nws-forecast.ts",
	"sbcfire-news": "./scrapers/sbcfire-news.ts",
	"cvfd-news": "./scrapers/cvfd-news.ts",
	"sbclib-events": "./scrapers/sbclib-events.ts",
	"sbparks-events": "./scrapers/sbparks-events.ts",
	"cbwcd-events": "./scrapers/cbwcd-events.ts",
	"yanksair-events": "./scrapers/yanksair-events.ts",
	// Phase 4 Task 4.2 (headlines-elsewhere press ingestion, 2026-08-18)
	// champion-news is intentionally unregistered (2026-08-26): its terms
	// prohibit the access it performs, and a written permission request is with
	// the Publisher. Unregistering rather than flagging is the point — nothing,
	// including a hand-run `node src/run-one.ts`, can invoke a scraper that is
	// not here. The file is kept, not deleted: re-registering is one line if
	// permission arrives. Reasoning in src/gates/tos-config.ts.
	"dailybulletin-news": "./scrapers/dailybulletin-news.ts",
	// Press expansion (student papers + NBC4 keyword-filtered, 2026-08-19)
	"quest-news": "./scrapers/quest-news.ts",
	"bulldogtimes-news": "./scrapers/bulldogtimes-news.ts",
	"breeze-news": "./scrapers/breeze-news.ts",
	// nbc4-news is intentionally unregistered (2026-11-06), the Champion treatment:
	// its station terms prohibit robots and scraping. Re-registering is one line if
	// the operator decides otherwise. Reasoning in src/gates/tos-config.ts.
	// Regional press, keyword-filtered (2026-11-06)
	"sbcsentinel-news": "./scrapers/sbcsentinel-news.ts",
	"ievoice-news": "./scrapers/ievoice-news.ts",
	// Official county election results (2026-11-06)
	"rov-results": "./scrapers/rov-results.ts",
	// Phase 4 Task 4.8 (high school sports, 2026-08-23). Three schools, one
	// Home Campus core; Chino Hills has no Home Campus site and is separate.
	"chinohigh-sports": "./scrapers/chinohigh-sports.ts",
	"ayala-sports": "./scrapers/ayala-sports.ts",
	"donlugo-sports": "./scrapers/donlugo-sports.ts",
	// Chino Hills has no Home Campus site; CIF-SS's widget serves it instead.
	"chinohills-sports": "./scrapers/chinohills-sports.ts",
	// Minutes are ingested from a hand-dropped directory, not fetched: the
	// Laserfiche host that publishes them disallows automated retrieval.
	"chinohills-minutes": "./scrapers/chinohills-minutes.ts",
	// Chino agendas and minutes saved by hand from Legistar, for meetings the
	// Web API cannot supply.
	"chino-legistar-drop": "./scrapers/chino-legistar-drop.ts",
	// Earthquakes (2026-09-02). Federal, public domain, no robots.txt.
	"usgs-quakes": "./scrapers/usgs-quakes.ts",
	// Second Chino Airport museum (2026-09-04). No API; server-rendered listing.
	"planesoffame-events": "./scrapers/planesoffame-events.ts",
	// CVUSD district + high school calendars (2026-09-04). The CMS's own JSON
	// API, found in its bundled JS; this is where school performing arts live.
	"cvusd-calendar": "./scrapers/cvusd-calendar.ts",
	// Community theatre season page (2026-09-04). Google Sites, no API; the
	// most churn-prone source here — expect a re-diagnose within a season or two.
	"chinotheatre-events": "./scrapers/chinotheatre-events.ts",
};
