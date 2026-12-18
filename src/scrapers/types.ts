import type { Db } from "../db/index.ts";
import type { FetchOpts, RawResult } from "../fetch.ts";

export type FetchMethod = "api" | "rss" | "html" | "pdf" | "captions" | "email";

// Recommended doc_type values: 'agenda','minutes','packet','video','captions',
// 'news_release','alert','license_report','feed','listing'
// Recommended item_type values: 'agenda_item','vote','news_release','alert',
// 'license_event','transcript_segment','event'

export interface ScraperCounts {
	documentsFetched: number;
	documentsNew: number;
	itemsSeen: number;
	itemsNew: number;
}

export interface FetchedDocument {
	documentId: number;
	body: Buffer;
	fromCache: boolean;
	contentType: string | null;
	finalUrl: string;
}

export interface NewItemInput {
	document_id: number;
	source_url: string; // the deepest stable link a READER should click; never empty
	item_type: string;
	// Required — see NewItem in db/index.ts. Item identity is (document url,
	// item_type, external_id); without one an item duplicates on every run.
	// Derive a stable id if the source lacks a native one.
	external_id: string;
	title?: string | null;
	body?: string | null;
	meta?: unknown; // JSON-serializable
	occurred_at?: string | null; // ISO date/datetime
}

export interface ScraperContext {
	sourceId: number;
	db: Db;
	counts: ScraperCounts;
	// Runs fn in one transaction. On rollback the new-row counts go back too,
	// so a failed run never reports rows it did not keep.
	atomically: <T>(fn: () => T) => T;
	// Polite fetch WITHOUT archiving (probing endpoints, listing pages you discard).
	fetchRaw: (url: string, opts?: FetchOpts) => Promise<RawResult>;
	// Polite fetch + raw archive + documents row. Handles conditional GET and
	// dedup by content hash; returns cached body on 304. Use for anything a
	// stored item will reference.
	fetchDocument: (
		url: string,
		meta: {
			docType: string;
			title?: string;
			meetingDate?: string;
			location?: string; // meeting location when the source provides one
			eventKey?: string; // source-native event id (Legistar EventId etc.)
			// ONLY for documented public APIs whose robots.txt targets crawlers, not
			// API clients (e.g. api.weather.gov's blanket Disallow). Note the
			// justification via ctx.note() when used.
			skipRobots?: boolean;
			// Turns the request into a POST with this JSON body. For APIs that
			// are POST-only (Home Campus's schedule endpoint, Task 4.8). The
			// conditional-GET path is skipped for these: a POST has no cached
			// representation to revalidate.
			jsonBody?: unknown;
			// Asserts the POST body has no side effects, so a 5xx or a transport
			// error may be retried. Omit it and the POST is tried exactly once.
			bodyIsIdempotent?: boolean;
			// Always fetch in full: send no If-None-Match/If-Modified-Since. For
			// servers whose validators never change while the page does (a 304
			// would replay the first copy ever fetched, forever).
			noRevalidate?: boolean;
			// Removes per-request noise before the body is hashed and archived.
			//
			// Documents are content-addressed, so a source that embeds a fresh
			// CSRF token or a live build timestamp in otherwise identical markup
			// mints a new document row and a new raw-archive file on EVERY run.
			// One feed doing that is a footnote; a source fetched once per sport
			// is 36 a day, forever.
			//
			// What survives is what gets archived, so a stripper must remove only
			// what carries no information — a token, not content.
			stripVolatile?: (body: Buffer) => Buffer;
		},
	) => Promise<FetchedDocument>;
	// Archive + documents row for bytes we ALREADY hold, with no HTTP fetch.
	//
	// For sources a person retrieves by hand because automated retrieval is not
	// permitted (Chino Hills minutes: the Laserfiche portal's robots.txt
	// disallows every document URL, so a human downloads through a browser and
	// the pipeline ingests from a drop directory). The bytes take the same
	// content-addressed path as a fetched document, so re-dropping a file
	// already ingested is a no-op and the offsite backup picks it up unchanged.
	//
	// `url` is the reader-facing link recorded for the document, not something
	// this ever requests. It must be a real, stable page a reader could open.
	ingestLocal: (
		body: Buffer,
		meta: {
			url: string;
			docType: string;
			ext?: string; // archive extension; defaults to 'pdf'
			title?: string;
			meetingDate?: string;
			location?: string;
			eventKey?: string;
		},
	) => { documentId: number; isNew: boolean };
	insertItem: (item: NewItemInput) => { id: number; isNew: boolean };
	// Data-quality observations, failure modes, open questions -> POC report.
	note: (msg: string) => void;
}

export interface ScraperFetchDefaults {
	failClosedRobots?: boolean;
	allowedHosts?: string[];
	manualRedirect?: boolean;
	maxRedirectHops?: number;
}

export interface ScraperDef {
	key: string;
	name: string;
	baseUrl: string;
	method: FetchMethod;
	fetchDefaults?: ScraperFetchDefaults;
	// args: extra CLI arguments forwarded by run-one.ts (`npm run one <key> -- <args>`),
	// for scraper-specific modes like targeted backfills. Absent in poc runs.
	run: (ctx: ScraperContext, args?: string[]) => Promise<void>;
}
