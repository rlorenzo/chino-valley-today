// San Bernardino County Registrar of Voters election results. One public page
// holds every contest in the election, so each item's identity leads with the
// election date. Re-reads update a contest in place as the registrar posts new
// counts. An all-county page with no contest for us is the normal state
// between elections.
import * as cheerio from "cheerio";
import type { ScraperDef } from "./types.ts";

// ponytail: the county's vendor page for the 2026-11-03 election. The old
// results.rov.sbcounty.gov page froze at the election-night report, so point
// this at the next election's index when the county posts it.
const RESULTS_URL =
	"https://www.livevoterturnout.com/ENR/sanbernardinocaenr/3/en/Index_3.html";
// Chino Basin Water Conservation District is a different body whose divisions
// are not specific to our two cities, so "Chino" alone is too broad.
const LOCAL_CONTEST_RE = /^(?:City of Chino(?: Hills)? |Chino Valley )/;

export interface RovChoice {
	name: string;
	votes: number;
	percent: string;
}

export interface RovContest {
	name: string;
	choices: RovChoice[];
}

export interface RovResults {
	electionDate: string;
	report: string;
	// The registrar's own label, such as "Certified Final Results". Null when
	// the page omits it.
	status: string | null;
	contests: RovContest[];
}

const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

/** Returns null when the page no longer has the shape this was written for. */
export function parseRovResults(html: string): RovResults | null {
	const $ = cheerio.load(html);
	const dateMatch = $(".election-title")
		.text()
		.match(/([A-Z][a-z]+) (\d{1,2}), (\d{4})/);
	const month = MONTHS.indexOf(dateMatch?.[1] ?? "") + 1;
	const updated = $("#lblLastPublishedDateTime").text().trim();
	if (!dateMatch || month === 0 || !updated) return null;

	const contests: RovContest[] = [];
	let unreadable = false;
	$(".list-item").each((_, item) => {
		const name = $(item).find(".race-title").text().replace(/\s+/g, " ").trim();
		if (!LOCAL_CONTEST_RE.test(name)) return;

		const choices: RovChoice[] = [];
		$(item)
			.find("tr.content-row")
			.each((_, row) => {
				const choice = $(row)
					.find('[data-candidate] span[aria-hidden="true"]')
					.text()
					.trim();
				const votes = Number(
					$(row).find("[data-votes]").text().replace(/,/g, "").trim(),
				);
				if (!choice || !Number.isSafeInteger(votes)) {
					unreadable = true;
					return;
				}
				// Every contest lists a write-in line; it is noise unless it drew votes.
				if (choice === "Write-in" && votes === 0) return;
				choices.push({
					name: choice,
					votes,
					percent: $(row).find("[data-percent]").text().trim(),
				});
			});
		// A contest with no rows means the markup moved. Storing it would replace
		// good counts with nothing.
		if (choices.length === 0) unreadable = true;
		choices.sort((a, b) => b.votes - a.votes);
		contests.push({ name, choices });
	});

	if (unreadable) return null;

	return {
		electionDate: `${dateMatch[3]}-${String(month).padStart(2, "0")}-${dateMatch[2].padStart(2, "0")}`,
		report: `website update of ${updated}`,
		status: $("#electionSummaryTextBox h1").first().text().trim() || null,
		contests,
	};
}

const scraper: ScraperDef = {
	key: "rov-results",
	name: "San Bernardino County Registrar of Voters (election results)",
	baseUrl: RESULTS_URL,
	method: "html",
	async run(ctx) {
		const doc = await ctx.fetchDocument(RESULTS_URL, {
			docType: "election_results",
			title: "San Bernardino County election results",
		});
		const results = parseRovResults(doc.body.toString("utf8"));
		if (!results) throw new Error("results page shape not recognized");

		for (const contest of results.contests) {
			ctx.insertItem({
				document_id: doc.documentId,
				source_url: RESULTS_URL,
				item_type: "election_result",
				external_id: `${results.electionDate}:${contest.name}`,
				title: contest.name,
				body: contest.choices
					.map(
						(c) =>
							`${c.name} ${c.votes.toLocaleString("en-US")} (${c.percent})`,
					)
					.join(", "),
				occurred_at: `${results.electionDate}T00:00:00.000Z`,
				meta: {
					report: results.report,
					status: results.status,
					choices: contest.choices,
				},
			});
		}
		ctx.note(
			`${results.report}: ${results.contests.length} local contest(s). A 0-contest run is normal between elections.`,
		);
	},
};

export default scraper;
