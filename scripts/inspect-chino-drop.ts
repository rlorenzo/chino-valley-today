// Suggests the drop name for agendas and minutes saved from chino.legistar.com,
// read from each document's own text rather than its download name.
//
// Usage: node scripts/inspect-chino-drop.ts <file.pdf|file.txt> ...
// Prints one JSON line per file: kind, body, date, item count, suggested name.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import {
	BODIES,
	extractNumberedItems,
	mastheadDate,
} from "../src/scrapers/chino-legistar-drop.ts";
import { readMinutesText } from "../src/scrapers/chinohills-minutes.ts";

for (const file of process.argv.slice(2)) {
	const ext = file.toLowerCase().endsWith(".txt") ? "txt" : "pdf";
	const read = await readMinutesText(readFileSync(file), ext);
	if (typeof read === "string") {
		console.log(JSON.stringify({ file: basename(file), error: read }));
		continue;
	}
	const head = read.text.slice(0, 4000).toUpperCase();
	const bodySlug =
		Object.entries(BODIES).find(([, name]) =>
			head.includes(`CHINO ${name.toUpperCase()}`),
		)?.[0] ?? null;
	const kind = /^\s*MINUTES\s*$/m.test(head)
		? "minutes"
		: /^\s*AGENDA\s*$/m.test(head)
			? "agenda"
			: null;
	const date = mastheadDate(read.text);
	console.log(
		JSON.stringify({
			file: basename(file),
			kind,
			body: bodySlug,
			date,
			items: extractNumberedItems(read.text).length,
			suggested:
				kind && bodySlug && date
					? `chino-${bodySlug}-${date}-${kind}.${ext}`
					: null,
			firstLines: read.text
				.split("\n")
				.map((l) => l.trim())
				.filter(Boolean)
				.slice(0, 6),
		}),
	);
}
