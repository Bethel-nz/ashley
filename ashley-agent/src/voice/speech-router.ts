export interface SpeechDecision {
	mode: "speak" | "text_only";
	text: string;
	reason: string;
}

export class SpeechRouter {
	constructor(private maxSpokenChars: number) {}

	decide(text: string): SpeechDecision {
		const trimmed = text.trim();
		if (!trimmed) {
			return { mode: "text_only", text: "", reason: "empty_response" };
		}

		if (trimmed.length <= this.maxSpokenChars) {
			return { mode: "speak", text: trimmed, reason: "within_budget" };
		}

		const clipped = clipAtSentence(trimmed, this.maxSpokenChars);
		return {
			mode: "speak",
			text: `${clipped} I kept the rest on screen.`,
			reason: "clipped_for_budget",
		};
	}
}

function clipAtSentence(text: string, limit: number): string {
	const bounded = text.slice(0, limit).trim();
	const lastSentence = Math.max(
		bounded.lastIndexOf("."),
		bounded.lastIndexOf("?"),
		bounded.lastIndexOf("!"),
	);
	if (lastSentence > limit * 0.45) return bounded.slice(0, lastSentence + 1);
	const lastSpace = bounded.lastIndexOf(" ");
	return lastSpace > 0 ? `${bounded.slice(0, lastSpace)}...` : `${bounded}...`;
}
