// Approve or reject Chino Youth Museum events read off newsletter flyers by a
// vision LLM (src/scrapers/cym-newsletter-mail.ts). Until approved they stay
// off Today and the calendar.
//
//   npm run cym:review                  list pending events
//   npm run cym:review approve 12 13    approve by item id
//   npm run cym:review reject 14        drop from the queue, or withdraw an
//                                       approved event; never shown
//
// Check each against its flyer (the URL is printed) before approving.
import { pathToFileURL } from "node:url";
import { openDb } from "./db/index.ts";
import { reconcile } from "./scrapers/cym-newsletter-mail.ts";

interface Pending {
	id: number;
	title: string;
	occurred_at: string;
	meta: string;
}

export function pendingEvents(db: ReturnType<typeof openDb>): Pending[] {
	return db.raw
		.prepare(
			`SELECT i.id, i.title, i.occurred_at, i.meta FROM items i
         JOIN documents d ON d.id = i.document_id
         JOIN sources s ON s.id = d.source_id
        WHERE s.key = 'cym-newsletter-mail'
          AND json_extract(i.meta, '$.review') = 'pending'
        ORDER BY i.occurred_at, i.id`,
		)
		.all() as unknown as Pending[];
}

/**
 * Records a decision on events (pending ones, or approved ones when
 * rejecting, which withdraws them) and returns how many it took. The decision
 * belongs to the event's content: reconcile applies it to every reading with
 * the same content, so an unchanged reprint in a later newsletter keeps it.
 */
export function decide(
	db: ReturnType<typeof openDb>,
	ids: number[],
	verdict: "approved" | "rejected",
): number {
	const from =
		verdict === "rejected" ? "('pending', 'approved')" : "('pending')";
	const stmt = db.raw.prepare(
		`UPDATE items SET meta = json_set(meta, '$.decision', ?, '$.decidedAt', ?)
		  WHERE id = ? AND json_extract(meta, '$.review') IN ${from}`,
	);
	return db.atomically(() => {
		const at = new Date().toISOString();
		let n = 0;
		for (const id of new Set(ids))
			n += Number(stmt.run(verdict, at, id).changes);
		if (n) reconcile(db);
		return n;
	});
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const db = openDb();
	const [cmd, ...rest] = process.argv.slice(2);
	if (cmd === "approve" || cmd === "reject") {
		// Ids only, no "all": these are Tier C, and EDITORIAL.md requires an
		// explicit per-item acknowledgment.
		const bad = rest.filter((a) => !/^[1-9]\d*$/.test(a));
		if (bad.length || !rest.length) {
			console.error(
				`${bad.length ? `Not item ids: ${bad.join(" ")}. ` : ""}` +
					"Usage: npm run cym:review approve|reject <item id>...",
			);
			process.exit(1);
		}
		const ids = [...new Set(rest.map(Number))];
		const verdict = cmd === "approve" ? "approved" : "rejected";
		const n = decide(db, ids, verdict);
		console.log(
			`${verdict} ${n} of ${ids.length} event(s)` +
				(n < ids.length
					? " (the rest were already decided or not museum events)"
					: ""),
		);
	} else {
		const pending = pendingEvents(db);
		if (!pending.length) console.log("No museum events waiting for approval.");
		for (const p of pending) {
			const m = JSON.parse(p.meta);
			const when = new Date(p.occurred_at).toLocaleString("en-US", {
				timeZone: "America/Los_Angeles",
				weekday: "short",
				month: "short",
				day: "numeric",
			});
			console.log(
				`#${p.id}  ${when}, ${m.eventTimes ?? "time not listed"}  ${p.title}` +
					`${m.price ? `  [${m.price}]` : ""}\n      at: ${m.venue}\n      flyer: ${m.flyerUrl}` +
					(m.sent ? ` (newsletter sent ${m.sent.slice(0, 10)})` : ""),
			);
		}
	}
}
