import type { Db } from "./db/index.ts";
import { type FetchOpts, politeFetch, type RawResult } from "./fetch.ts";
import { type Codec, recorded, recording } from "./replay.ts";
import type { ScraperContext, ScraperDef } from "./scrapers/types.ts";
import { extFor, readRaw, saveRaw } from "./store.ts";

/**
 * A scraper's `fetchDefaults` record the terms its source was onboarded under —
 * fail-closed robots, manual redirect inspection, the hosts it may touch. They
 * are one-way: this merges them over a caller's options and refuses any call
 * that tries to relax one, rather than quietly letting the caller win. Shared by
 * fetchRaw and fetchDocument so the two can never enforce different rules.
 */
function applyFetchDefaults(
	def: ScraperDef,
	url: string,
	opts: FetchOpts,
): FetchOpts {
	const defaults = def.fetchDefaults;
	if (!defaults) return opts;

	const violation = (msg: string) =>
		new Error(`[${def.key}] Invariant violation: ${msg}`);

	if (
		defaults.failClosedRobots &&
		(opts.skipRobots || opts.failClosedRobots === false)
	) {
		throw violation("cannot bypass failClosedRobots");
	}
	if (defaults.manualRedirect && opts.manualRedirect === false) {
		throw violation("cannot disable manualRedirect");
	}
	const { hostname } = new URL(url);
	if (defaults.allowedHosts && !defaults.allowedHosts.includes(hostname)) {
		throw violation(`host not in allowedHosts: ${hostname}`);
	}

	return {
		...opts,
		failClosedRobots: defaults.failClosedRobots || opts.failClosedRobots,
		skipRobots: defaults.failClosedRobots ? false : opts.skipRobots,
		manualRedirect: defaults.manualRedirect || opts.manualRedirect,
		allowedHosts: defaults.allowedHosts ?? opts.allowedHosts,
		maxRedirectHops: defaults.maxRedirectHops ?? opts.maxRedirectHops,
	};
}

const rawResultCodec: Codec<RawResult> = {
	encode: (r) =>
		Buffer.from(JSON.stringify({ ...r, body: r.body.toString("base64") })),
	decode: (b) => {
		const r = JSON.parse(b.toString("utf8"));
		return { ...r, body: Buffer.from(r.body, "base64") };
	},
};

// Every network read goes through here so a recording captures all of it
// (see replay.ts). The key is the method and URL: a POST's body is part of
// what was asked, so it is part of the key too.
function fetchVia(url: string, opts: FetchOpts): Promise<RawResult> {
	const key = `fetch ${url} ${opts.jsonBody === undefined ? "" : JSON.stringify(opts.jsonBody)}`;
	return recorded(key, () => politeFetch(url, opts), rawResultCodec);
}

export function buildContext(
	db: Db,
	def: ScraperDef,
): { ctx: ScraperContext; notes: string[] } {
	const sourceId = db.upsertSource({
		key: def.key,
		name: def.name,
		base_url: def.baseUrl,
		method: def.method,
	});
	const notes: string[] = [];
	const counts = {
		documentsFetched: 0,
		documentsNew: 0,
		itemsSeen: 0,
		itemsNew: 0,
	};

	const ctx: ScraperContext = {
		sourceId,
		db,
		counts,
		note(msg) {
			notes.push(msg);
			console.log(`  [${def.key}] ${msg}`);
		},
		fetchRaw: (url, opts) =>
			fetchVia(url, applyFetchDefaults(def, url, opts ?? {})),
		async fetchDocument(url, meta) {
			// No conditional GET while recording: a 304 answers this machine's
			// DB, and the machine replaying it may not hold that document.
			// noRevalidate: the server's validators are static, so a 304 is a lie.
			const prev =
				recording() || meta.noRevalidate ? undefined : db.latestDocument(url);
			// A jsonBody makes this a POST, and politeFetch drops the conditional
			// headers in that case: a POST has no cached representation to
			// revalidate. So the 304 branch below stays reachable only for GETs.
			const res = await fetchVia(
				url,
				applyFetchDefaults(def, url, {
					etag: prev?.etag ?? undefined,
					lastModified: prev?.last_modified ?? undefined,
					skipRobots: meta.skipRobots,
					jsonBody: meta.jsonBody,
					bodyIsIdempotent: meta.bodyIsIdempotent,
				}),
			);
			counts.documentsFetched++;
			if (res.notModified && prev) {
				db.touchDocument(prev.id);
				return {
					documentId: prev.id,
					body: readRaw(prev.raw_path),
					fromCache: true,
					contentType: null,
					finalUrl: res.finalUrl || url,
				};
			}
			if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
			// Hash and archive what the scraper says is the stable part. The
			// stripped bytes are what gets stored, so the archive and the hash
			// never describe different things.
			const stored = meta.stripVolatile
				? meta.stripVolatile(res.body)
				: res.body;
			const { hash, rawPath } = saveRaw(stored, extFor(res.contentType, url));
			const { id, isNew } = db.insertDocument({
				source_id: sourceId,
				url,
				doc_type: meta.docType,
				title: meta.title ?? null,
				meeting_date: meta.meetingDate ?? null,
				content_hash: hash,
				raw_path: rawPath,
				etag: res.etag,
				last_modified: res.lastModified,
				location: meta.location ?? null,
				event_key: meta.eventKey ?? null,
			});
			if (isNew) counts.documentsNew++;
			return {
				documentId: id,
				body: stored,
				fromCache: !isNew,
				contentType: res.contentType,
				finalUrl: res.finalUrl,
			};
		},
		ingestLocal(body, meta) {
			// Same archive path a fetched document takes: content-addressed, so
			// dropping a file that was already ingested rewrites nothing and
			// mints no second row. etag/last_modified stay null because no
			// server ever served these bytes to us.
			const { hash, rawPath } = saveRaw(body, meta.ext ?? "pdf");
			const { id, isNew } = db.insertDocument({
				source_id: sourceId,
				url: meta.url,
				doc_type: meta.docType,
				title: meta.title ?? null,
				meeting_date: meta.meetingDate ?? null,
				content_hash: hash,
				raw_path: rawPath,
				etag: null,
				last_modified: null,
				location: meta.location ?? null,
				event_key: meta.eventKey ?? null,
			});
			counts.documentsFetched++;
			if (isNew) counts.documentsNew++;
			return { documentId: id, isNew };
		},
		atomically(fn) {
			const { documentsNew, itemsNew } = counts;
			try {
				return db.atomically(fn);
			} catch (err) {
				Object.assign(counts, { documentsNew, itemsNew });
				throw err;
			}
		},
		insertItem(item) {
			counts.itemsSeen++;
			const r = db.insertItem(item);
			if (r.isNew) counts.itemsNew++;
			return r;
		},
	};
	return { ctx, notes };
}
