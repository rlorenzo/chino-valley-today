import { defineCollection, z } from "astro:content";
import { file, glob } from "astro/loaders";

// This schema is the last-line validator, after Gate 1 and Gate 2.
//
// It mirrors exactly what renderPostFile() in src/pipeline/posts.ts writes. That
// is the point of using content collections here: a post whose frontmatter drifts
// from the pipeline's output fails the BUILD rather than publishing malformed, so
// a schema change on either side surfaces immediately instead of silently
// shipping a broken page.
//
// Posts are read from the repo's own content/published/ directory — the site does
// not own or copy the corpus, it renders it. Only `published` is built; queue,
// held and rejected are working state and must never reach the public site.
// A local creator's featured TikTok post (EDITORIAL.md "Local creators"),
// written by src/creators/export.ts and by the daily brief.
const tiktokVideoUrl = z
	.string()
	.regex(/^https:\/\/www\.tiktok\.com\/@[a-z0-9._]{2,24}\/video\/\d{15,20}$/);
const tiktokProfileUrl = z
	.string()
	.regex(/^https:\/\/www\.tiktok\.com\/@[a-z0-9._]{2,24}$/);
const creatorVideo = z.object({
	video_id: z.string().regex(/^\d{15,20}$/),
	url: tiktokVideoUrl,
	handle: z.string(),
	display_name: z.string(),
	profile_url: tiktokProfileUrl,
	description: z.string().min(1).max(200),
});

const posts = defineCollection({
	loader: glob({
		pattern: "**/*.md",
		base: "../content/published",
	}),
	schema: z
		.object({
			title: z.string(),

			// Every value the pipeline can emit. `business_narrative` is included
			// deliberately: it is live in content/published/ but still missing from the
			// NewPost union in posts.ts, which uses a commented cast. If that union is
			// ever widened, this list is the other half of the change.
			post_type: z.enum([
				"meeting_preview",
				"meeting_recap",
				"business_tracker",
				"business_narrative",
				"news_digest",
				"alert",
				"daily-brief",
				"podcast",
			]),

			// EDITORIAL.md's routing tiers. Tier C reaching a build at all means a human
			// approved it with an explicit acknowledgment; the site does not re-decide.
			tier: z.enum(["A", "B", "C"]),

			date: z.coerce.date(),
			meeting_date: z.string().optional(),

			// The LA calendar day a daily brief covers; it is the brief's permalink
			// (/brief/YYYY-MM-DD) and its identity, so a brief without one is a
			// build failure, not a page at a broken URL.
			brief_date: z
				.string()
				.regex(/^\d{4}-\d{2}-\d{2}$/)
				.optional(),

			// daily-brief only: the week-ahead calendar events the index's
			// "coming up" rail renders. Structured data from the assembler —
			// the site lays it out, it does not compose it.
			events_ahead: z
				.array(
					z.object({
						date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
						time: z.string().nullable(),
						title: z.string(),
						venue: z.string().nullable(),
						url: z.string().url(),
						// Present only on a consolidated holiday closure, where
						// `title` is the holiday: who is closed that day, one entry
						// per calendar that posted a notice. The page links each of
						// them, so folding five identical notices into one row still
						// leaves every notice reachable at its own listing.
						closed: z
							.array(z.object({ label: z.string(), url: z.string().url() }))
							.nonempty()
							.optional(),
					}),
				)
				.optional(),

			// Provenance is structural, not decorative: EDITORIAL.md's first rule is
			// "no source, no claim". A post with an empty sources list is a build
			// failure, not a page with a missing footer.
			sources: z.array(z.string().url()).nonempty(),

			// Secondary press links cited for attribution rather than primary civic provenance.
			attributions: z.array(z.string().url()).optional(),

			// daily-brief only: the local creators' TikTok posts its body carries
			// as cards. Its presence is what makes a page ship
			// /js/creator-video.js (for briefs from before the player was
			// embedded); the cards themselves are in the body. Only
			// TikTok video URLs are accepted, so a bad row fails the build rather
			// than putting an arbitrary link behind a "Watch on TikTok" label.
			creator_videos: z.array(creatorVideo).optional(),

			// Topics are classified by the pipeline (src/pipeline/topics.ts), which
			// owns the source keys and item types that identify a subject. The site
			// renders what it is told and no longer guesses from the title. Optional
			// because most post types carry no topic by design (briefs and digests
			// span every subject; secondary press is attribution, not record).
			topics: z
				.array(z.enum(["planning", "cvusd", "business", "safety", "sports"]))
				.optional(),

			// podcast only: the pipeline writes these once the audio is rendered.
			// The MP3 itself lands in site/public/audio/ on the host (see
			// deploy/README.md), so the site only ever handles the URL and the
			// numbers describing it.
			audio_url: z.string().url().optional(),
			audio_bytes: z.number().int().optional(),
			duration_sec: z.number().int().optional(),
			chapters: z
				.array(
					z.object({
						title: z.string(),
						start_sec: z.number().int(),
					}),
				)
				.optional(),
		})
		.refine(
			(d) => d.post_type !== "daily-brief" || d.brief_date !== undefined,
			{
				message: "a daily-brief post must carry brief_date",
			},
		)
		// The audio IS the episode. A podcast post approved by hand while its
		// render was still failing would otherwise build as a page with no
		// player and a feed item with no enclosure.
		.refine(
			(d) =>
				d.post_type !== "podcast" ||
				(d.audio_url !== undefined &&
					d.audio_bytes !== undefined &&
					d.duration_sec !== undefined),
			{
				message:
					"a podcast post must carry audio_url, audio_bytes and duration_sec",
			},
		),
});

// One file per election, revised in place by src/pipeline/election-page.ts.
const elections = defineCollection({
	loader: glob({ pattern: "*.json", base: "../content/elections" }),
	schema: z.object({
		election_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
		report: z.string(),
		status: z.string().nullable(),
		updated_at: z.coerce.date(),
		source_url: z.string().url(),
		contests: z
			.array(
				z.object({
					group: z.string(),
					name: z.string(),
					choices: z
						.array(
							z.object({
								name: z.string(),
								votes: z.number().int(),
								percent: z.string(),
							}),
						)
						.nonempty(),
				}),
			)
			.nonempty(),
		history: z.array(
			z.object({ report: z.string(), updated_at: z.coerce.date() }),
		),
	}),
});

// The /creators/ page. One file each, rewritten whole by src/creators/export.ts
// (a removal has to reach git, and push-posts.sh never stages deletions).
// Profiles exist only for creators who agreed to be featured.
const creators = defineCollection({
	loader: file("../content/creators/creators.json"),
	schema: z.object({
		platform: z.literal("tiktok"),
		handle: z.string(),
		display_name: z.string(),
		covers: z.string().nullable(),
		profile_url: tiktokProfileUrl,
	}),
});

const creatorVideos = defineCollection({
	loader: file("../content/creators/videos.json"),
	schema: creatorVideo.extend({
		platform: z.literal("tiktok"),
		published_at: z.coerce.date(),
	}),
});

export const collections = { posts, elections, creators, creatorVideos };
