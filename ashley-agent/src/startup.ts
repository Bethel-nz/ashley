import { statSync } from "node:fs";
import type { AshleyBridge } from "./bridge";

export interface RecentTurn {
	session_id: string;
	user_msg: string;
	ashley_msg: string;
	created_at: string;
}

function minutesSince(iso: string): number {
	return (Date.now() - new Date(iso).getTime()) / 60_000;
}

function friendlyGap(minutes: number): string {
	if (minutes < 2) return "just now";
	if (minutes < 60) return `${Math.round(minutes)} minutes ago`;
	const hours = minutes / 60;
	if (hours < 24)
		return `${Math.round(hours)} hour${Math.round(hours) === 1 ? "" : "s"} ago`;
	const days = hours / 24;
	return `${Math.round(days)} day${Math.round(days) === 1 ? "" : "s"} ago`;
}

function isNewInstall(dataDir: string): boolean {
	try {
		const stat = statSync(dataDir);
		return minutesSince(stat.birthtime.toISOString()) < 30;
	} catch {
		return false;
	}
}

const GREETING_STYLES = [
	"Open with a single warm question — skip pleasantries, go straight to genuine curiosity.",
	"Be brief and punchy. One sharp opener, then wait.",
	"Be a little playful — something light before getting to business.",
	"Acknowledge the context naturally, then ask what's on their mind.",
	"Skip the hello — just open with something real and let them respond.",
	"Be calm and present. A short, grounded opener. Less is more.",
	"Match their energy — if it's been a while, note it lightly and re-engage.",
];

function pickGreetingStyle(): string {
	const override = process.env.ASHLEY_GREETING_STYLE;
	if (override?.trim()) return override.trim();
	return GREETING_STYLES[Math.floor(Math.random() * GREETING_STYLES.length)]!;
}

export function buildStartupMessage(
	recentTurns: RecentTurn[],
	dataDir: string,
): string {
	const style = pickGreetingStyle();
	const isNew = recentTurns.length === 0 && isNewInstall(dataDir);

	if (isNew) {
		return [
			"[SYSTEM: session_start, new_user]",
			"",
			"This is the very first session. You have no prior history with this person.",
			"They just set you up. Welcome them — you're meeting for the first time.",
			"Ask them who they are, what they work on, and what they'd like your help with.",
			"Keep it conversational, not like a form. One or two questions at a time.",
			`Greeting style: ${style}`,
		].join("\n");
	}

	if (recentTurns.length === 0) {
		return [
			"[SYSTEM: session_start, no_recent_history]",
			"",
			"You're starting fresh — no conversation history was found yet.",
			`Greeting style: ${style}`,
		].join("\n");
	}

	const lastTurn = recentTurns[recentTurns.length - 1]!;
	const gap = friendlyGap(minutesSince(lastTurn.created_at));
	const date = lastTurn.created_at.slice(0, 10);

	return [
		`[SYSTEM: session_start, returning_user, last_seen=${gap}]`,
		"",
		`Last conversation: ${gap} (${date}).`,
		`Last user message: "${lastTurn.user_msg.slice(0, 120)}${lastTurn.user_msg.length > 120 ? "…" : ""}"`,
		`Your last response: "${lastTurn.ashley_msg.slice(0, 120)}${lastTurn.ashley_msg.length > 120 ? "…" : ""}"`,
		"",
		"Greet them naturally — don't recite these facts verbatim.",
		`Greeting style: ${style}`,
	].join("\n");
}

export async function fetchStartupMessage(
	bridge: AshleyBridge,
	dataDir: string,
): Promise<string> {
	const recentResp = await bridge
		.send<RecentTurn[]>({ op: "fetch_recent_turns", n: 3 })
		.catch(() => null);
	const recentTurns: RecentTurn[] = recentResp?.ok ? (recentResp.data ?? []) : [];
	return buildStartupMessage(recentTurns, dataDir);
}

export interface HealthStatus {
	factsOk: boolean;
	episodicOk: boolean;
	factCount: number;
	/** Human-readable one-liner, e.g. "12 facts · episodic index ready". */
	summary: string;
}

/**
 * Pure data-returning health check. Use this from the TUI — it never writes
 * to stdout, so the alt-screen stays intact. CLI callers want
 * {@link runHealthCheck} instead, which prints `summary` and the leading label.
 */
export async function checkHealth(bridge: AshleyBridge): Promise<HealthStatus> {
	const [profileResult, recallResult] = await Promise.allSettled([
		bridge.send<Array<{ key: string; value: unknown }>>({
			op: "get_core_profile",
		}),
		bridge.send({ op: "recall", query: "", top_k: 1 }),
	]);

	const factsOk =
		profileResult.status === "fulfilled" && profileResult.value.ok;
	const episodicOk = recallResult.status === "fulfilled";
	const factCount =
		factsOk && profileResult.status === "fulfilled"
			? ((profileResult.value.data as any[]) ?? []).length
			: 0;

	const parts: string[] = [];
	if (factsOk) {
		parts.push(
			factCount > 0
				? `${factCount} fact${factCount === 1 ? "" : "s"}`
				: "no facts yet",
		);
	} else {
		parts.push("[!] facts DB unreadable — starting without profile");
	}
	parts.push(episodicOk ? "episodic index ready" : "[!] episodic memory unavailable");

	return { factsOk, episodicOk, factCount, summary: parts.join(" · ") };
}

export async function runHealthCheck(bridge: AshleyBridge): Promise<void> {
	process.stdout.write("Checking memory...");
	const status = await checkHealth(bridge);
	// Re-color warning lines for terminal output (the data form keeps them plain
	// so TUI consumers don't render escape codes as literal text).
	const colored = status.summary
		.replace(/\[!\][^·]*/g, (m) => `\x1b[33m${m.trim()}\x1b[0m`);
	process.stdout.write(` ${colored}\n`);
}
