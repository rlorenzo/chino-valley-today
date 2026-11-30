// NWS alert headlines name the ISSUING office ("by NWS San Diego CA"), and
// readers take that as the place the alert is about. Chino and Chino Hills sit
// in the San Diego office's forecast area, so wrap the office name in a note
// that opens on hover, keyboard focus, or tap (CSS in world.css, no JS). The
// headline text itself stays verbatim. Text inside links is skipped: a tap
// there must follow the link.
const OFFICE = "NWS San Diego CA";
const NOTE =
	"This is the National Weather Service office that issued the alert. Its forecast area includes Chino and Chino Hills.";
const SKIP = new Set(["a", "button", "code", "pre"]);

const tip = () => ({
	type: "element",
	tagName: "button",
	properties: { type: "button", className: ["nws-office"] },
	children: [
		{ type: "text", value: OFFICE },
		{
			type: "element",
			tagName: "span",
			properties: { className: ["nws-office__note"], role: "tooltip" },
			children: [{ type: "text", value: NOTE }],
		},
	],
});

/** "a NWS San Diego CA b" -> [text "a ", button, text " b"]. */
function splitOffice(value) {
	return value
		.split(OFFICE)
		.flatMap((part, i) => (i === 0 ? [part] : [tip(), part]))
		.filter((part) => part !== "")
		.map((part) =>
			typeof part === "string" ? { type: "text", value: part } : part,
		);
}

export const nwsOfficePlugin = {
	name: "nws-office",
	text(node, ctx) {
		if (!node.value.includes(OFFICE)) return;
		for (let p = ctx.parent(node); p; p = ctx.parent(p)) {
			if (p.type === "element" && SKIP.has(p.tagName)) return;
		}
		ctx.replaceNode(node, splitOffice(node.value));
	},
};
