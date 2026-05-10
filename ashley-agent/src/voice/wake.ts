export interface WakeMatch {
	phrase: string;
	remainingText: string;
}

export function normalizeSpeechText(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.split(/\s+/)
		.filter(Boolean)
		.join(" ");
}

export function detectWakePhrase(
	text: string,
	wakePhrases: string[],
): WakeMatch | null {
	const normalized = normalizeSpeechText(text);
	const phrase = wakePhrases.find((candidate) =>
		normalized.includes(normalizeSpeechText(candidate)),
	);
	if (!phrase) return null;

	const normalizedPhrase = normalizeSpeechText(phrase);
	const remainingText = normalized
		.replace(normalizedPhrase, "")
		.trim()
		.replace(/^(please|can you|could you)\s+/i, "")
		.trim();

	return { phrase, remainingText };
}
