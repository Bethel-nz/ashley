/**
 * Formats a number as a percentage string (e.g., 0.85 -> "85%")
 */
export function fmtPct(val: number): string {
	return `${Math.round(val * 100)}%`;
}

/**
 * Renders an ASCII bar chart
 * signed: if true, 0 is centered (e.g., [-|||||       ])
 */
export function bar(
	val: number,
	width: number,
	options: { signed?: boolean } = {},
): string {
	const halfWidth = Math.floor(width / 2);
	if (options.signed) {
		const filled = Math.round(Math.abs(val) * halfWidth);
		const spaces = halfWidth - filled;
		if (val >= 0) {
			return " ".repeat(halfWidth) + "|".repeat(filled) + " ".repeat(spaces);
		}
		return " ".repeat(spaces) + "|".repeat(filled) + " ".repeat(halfWidth);
	}
	const filled = Math.round(Math.max(0, Math.min(1, val)) * width);
	return "|".repeat(filled) + " ".repeat(width - filled);
}

/**
 * Right-pads a string
 */
export function padR(str: string, length: number): string {
	return str.padEnd(length);
}

/**
 * Left-pads a string
 */
export function padL(str: string, length: number): string {
	return str.padStart(length);
}
