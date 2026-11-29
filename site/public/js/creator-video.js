// Briefs published before 2026-11-28 baked a hidden "Play here" button into
// their creator cards instead of TikTok's player. This swaps each one for the
// player newer cards carry in their markup (components/CreatorVideos.astro),
// embedded and not started, and drops the per-card cookie line those cards
// repeat. Served as a file, not inline, so the site's CSP can keep script-src
// 'self'. With this script off, the old card still has its "Watch on TikTok"
// link.
(() => {
	const ID = /^\d{15,20}$/;
	for (const button of document.querySelectorAll("button[data-tiktok-play]")) {
		const id = button.getAttribute("data-tiktok-play") ?? "";
		if (!ID.test(id)) continue;
		const frame = document.createElement("iframe");
		frame.src = `https://www.tiktok.com/player/v1/${id}?rel=0&description=1&music_info=1`;
		frame.title = button.getAttribute("data-title") ?? "TikTok video";
		frame.loading = "lazy";
		frame.allow = "encrypted-media; fullscreen; picture-in-picture";
		frame.allowFullscreen = true;
		frame.referrerPolicy = "strict-origin-when-cross-origin";
		frame.className = "creator-video__frame";
		button
			.closest(".creator-video")
			?.querySelector(".creator-video__note")
			?.remove();
		button.replaceWith(frame);
	}
})();
