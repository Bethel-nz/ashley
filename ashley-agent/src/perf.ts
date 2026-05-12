// Lightweight performance recorder. Singleton — anywhere in the codebase can
// record an event without plumbing context through. Designed for sub-1s budget
// debugging, not production observability — events are kept in a bounded ring
// buffer in memory and discarded on process exit.
//
// Usage:
//   import { Perf } from "./perf";
//
//   // Async wrapper — preferred when you control the function:
//   await Perf.time("ipc", "recall", () => bridge.send({ op: "recall", ... }));
//
//   // Manual record — when you only have the duration:
//   Perf.record("llm", "groq:chat", durationMs, "ok");
//
//   // Inspect:
//   console.log(Perf.formatSummary(60_000));   // last 60s table
//   Perf.recent(20);                            // last 20 raw events
//
// Categories are loose strings — "ipc" / "tool" / "llm" / "memory" / "tts" /
// "render" / etc. Pick any namespace; the formatter groups by `category:label`.

import { estimateCost } from "./pricing";

export interface TokenUsage {
	prompt: number;
	completion: number;
	total: number;
}

export interface PerfEvent {
	category: string;
	label: string;
	durationMs: number;
	status: "ok" | "error";
	timestamp: number;
	tokens?: TokenUsage;
	costUsd?: number;
}

export interface PerfStats {
	count: number;
	total: number;
	min: number;
	max: number;
	p50: number;
	p95: number;
	p99: number;
	errors: number;
	tokensIn: number;
	tokensOut: number;
	costUsd: number;
}

const MAX_EVENTS = 2000;

class PerfRecorder {
	private events: PerfEvent[] = [];

	async time<T>(
		category: string,
		label: string,
		fn: () => Promise<T>,
	): Promise<T> {
		const t0 = performance.now();
		let status: "ok" | "error" = "ok";
		try {
			return await fn();
		} catch (err) {
			status = "error";
			throw err;
		} finally {
			this.record(category, label, performance.now() - t0, status);
		}
	}

	record(
		category: string,
		label: string,
		durationMs: number,
		status: "ok" | "error" = "ok",
		tokens?: TokenUsage,
	) {
		const costUsd = tokens && category === "llm"
			? estimateCost(label, tokens.prompt, tokens.completion)
			: undefined;
		this.events.push({
			category,
			label,
			durationMs,
			status,
			timestamp: Date.now(),
			tokens,
			costUsd,
		});
		if (this.events.length > MAX_EVENTS) this.events.shift();
	}

	/** Last n raw events, optionally filtered by category. Newest last. */
	recent(n = 20, category?: string): PerfEvent[] {
		const filtered = category
			? this.events.filter((e) => e.category === category)
			: this.events;
		return filtered.slice(-n);
	}

	/**
	 * Aggregate events from the last `windowMs` milliseconds, grouped by
	 * `category:label`. Returns count + percentile latencies + error counts.
	 */
	summary(windowMs = 60_000): Record<string, PerfStats> {
		const cutoff = Date.now() - windowMs;
		const buckets = new Map<
			string,
			{ durations: number[]; errors: number; tokensIn: number; tokensOut: number; cost: number }
		>();

		for (const e of this.events) {
			if (e.timestamp < cutoff) continue;
			const key = `${e.category}:${e.label}`;
			let b = buckets.get(key);
			if (!b) {
				b = { durations: [], errors: 0, tokensIn: 0, tokensOut: 0, cost: 0 };
				buckets.set(key, b);
			}
			b.durations.push(e.durationMs);
			if (e.status === "error") b.errors++;
			if (e.tokens) {
				b.tokensIn += e.tokens.prompt;
				b.tokensOut += e.tokens.completion;
			}
			if (e.costUsd) b.cost += e.costUsd;
		}

		const result: Record<string, PerfStats> = {};
		for (const [key, b] of buckets) {
			const sorted = [...b.durations].sort((a, b) => a - b);
			result[key] = {
				count: sorted.length,
				total: sorted.reduce((a, b) => a + b, 0),
				min: sorted[0] ?? 0,
				max: sorted[sorted.length - 1] ?? 0,
				p50: percentile(sorted, 0.5),
				p95: percentile(sorted, 0.95),
				p99: percentile(sorted, 0.99),
				errors: b.errors,
				tokensIn: b.tokensIn,
				tokensOut: b.tokensOut,
				costUsd: b.cost,
			};
		}
		return result;
	}

	/** Total cost across all LLM events in the window. */
	totalCost(windowMs = 60_000): number {
		const cutoff = Date.now() - windowMs;
		let total = 0;
		for (const e of this.events) {
			if (e.timestamp >= cutoff && e.costUsd) total += e.costUsd;
		}
		return total;
	}

	/**
	 * Human-readable table for dropping into the TUI chat panel.
	 * Sorted by total time descending — the slowest things float to the top.
	 */
	formatSummary(windowMs = 60_000): string {
		const summary = this.summary(windowMs);
		const entries = Object.entries(summary).sort(
			([, a], [, b]) => b.total - a.total,
		);
		if (entries.length === 0) {
			return `perf: no events in last ${(windowMs / 1000).toFixed(0)}s`;
		}
		const totalCost = this.totalCost(windowMs);
		const lines: string[] = [];
		lines.push(
			`perf snapshot — last ${(windowMs / 1000).toFixed(0)}s (${entries.length} ops, ${this.events.length} events buffered, $${totalCost.toFixed(4)})`,
		);
		lines.push("");
		lines.push("op                              n     p50     p95   total      in     out      $");
		lines.push("─".repeat(86));
		for (const [key, s] of entries) {
			const hasTokens = s.tokensIn > 0 || s.tokensOut > 0;
			lines.push(
				[
					key.slice(0, 30).padEnd(30),
					String(s.count).padStart(4),
					fmtMs(s.p50).padStart(7),
					fmtMs(s.p95).padStart(7),
					fmtMs(s.total).padStart(7),
					(hasTokens ? fmtTokens(s.tokensIn) : "").padStart(7),
					(hasTokens ? fmtTokens(s.tokensOut) : "").padStart(7),
					(s.costUsd > 0 ? `$${s.costUsd.toFixed(4)}` : "").padStart(8),
					(s.errors > 0 ? `!${s.errors}` : "").padStart(3),
				].join(" "),
			);
		}
		return lines.join("\n");
	}

	reset() {
		this.events = [];
	}

	/** Total events held in the ring buffer right now. */
	get bufferSize(): number {
		return this.events.length;
	}
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
	return sorted[idx]!;
}

function fmtMs(ms: number): string {
	if (ms < 10) return `${ms.toFixed(1)}ms`;
	if (ms < 1000) return `${ms.toFixed(0)}ms`;
	return `${(ms / 1000).toFixed(2)}s`;
}

function fmtTokens(n: number): string {
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
	return `${(n / 1_000_000).toFixed(2)}M`;
}

export const Perf = new PerfRecorder();
