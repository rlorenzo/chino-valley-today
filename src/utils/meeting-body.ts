// Whether two scrapers' names for a meeting body mean the same body.

function normalizeForMatch(s: string): string {
	return s
		.toLowerCase()
		.replace(/&/g, " and ")
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

// Deliberately permissive (substring containment either direction): the two
// sides come from different scrapers with different naming conventions
// ("City Council" vs "City Council Regular"), and a false negative here just
// means the preview falls back to a meeting-page link, never a wrong claim.
export function bodiesMatch(a: string, b: string): boolean {
	const na = normalizeForMatch(a);
	const nb = normalizeForMatch(b);
	if (!na || !nb) return false;
	return na === nb || na.includes(nb) || nb.includes(na);
}
