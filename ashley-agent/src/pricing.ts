// Per-model pricing in USD per million tokens. Update when providers change
// rates. Unknown models return 0 cost (visible in perf as zero, no fake math).

const PRICING_PER_M: Record<string, { input: number; output: number }> = {
	"openai/gpt-oss-120b": { input: 0.15, output: 0.60 },
	"openai/gpt-oss-20b": { input: 0.05, output: 0.20 },
	"meta-llama/llama-4-scout-17b-16e-instruct": { input: 0.11, output: 0.34 },
	"meta-llama/llama-4-maverick-17b-128e-instruct": { input: 0.20, output: 0.60 },
	"llama-3.3-70b-versatile": { input: 0.59, output: 0.79 },
	"claude-sonnet-4-5": { input: 3.0, output: 15.0 },
	"claude-sonnet-4-6": { input: 3.0, output: 15.0 },
	"claude-opus-4-7": { input: 15.0, output: 75.0 },
	"claude-haiku-4-5-20251001": { input: 0.8, output: 4.0 },
};

export function estimateCost(
	model: string,
	promptTokens: number,
	completionTokens: number,
): number {
	const p = PRICING_PER_M[model];
	if (!p) return 0;
	return (promptTokens * p.input + completionTokens * p.output) / 1_000_000;
}

export function isPricedModel(model: string): boolean {
	return model in PRICING_PER_M;
}
