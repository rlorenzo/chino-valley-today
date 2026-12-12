// The subscribed mailbox shared by the email ingesters (sbsheriff-nixle-mail,
// cym-newsletter-mail). Credentials and host come from .env:
//   NIXLE_IMAP_USER / NIXLE_IMAP_PASSWORD   required (Gmail app password)
//   NIXLE_IMAP_HOST / NIXLE_IMAP_PORT       default imap.gmail.com:993
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import { ROOT } from "../store.ts";

// The scraper runners don't load .env; mailbox credentials live there
// alongside the LLM key (same loading as src/llm/config.ts).
try {
	process.loadEnvFile(join(ROOT, ".env"));
} catch {
	// no .env — mailboxCredentials() returns null and the caller notes the gap
}

export function mailboxCredentials(): { user: string; pass: string } | null {
	const user = process.env.NIXLE_IMAP_USER;
	const pass = process.env.NIXLE_IMAP_PASSWORD;
	return user && pass ? { user, pass } : null;
}

/**
 * Connects, locks Gmail's All Mail (INBOX elsewhere), runs `fn`, and always
 * releases the lock and logs out.
 */
export async function withAllMail<T>(
	creds: { user: string; pass: string },
	fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
	const client = new ImapFlow({
		host: process.env.NIXLE_IMAP_HOST ?? "imap.gmail.com",
		port: parseInt(process.env.NIXLE_IMAP_PORT ?? "993", 10),
		secure: true,
		auth: creds,
		logger: false,
	});
	await client.connect();
	try {
		const allMail = (await client.list()).find((m) => m.specialUse === "\\All");
		const lock = await client.getMailboxLock(allMail?.path ?? "INBOX");
		try {
			return await fn(client);
		} finally {
			lock.release();
		}
	} finally {
		await client.logout().catch(() => client.close());
	}
}
