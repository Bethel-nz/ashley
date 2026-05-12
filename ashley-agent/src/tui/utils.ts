/**
 * Formats a number as a percentage string (e.g., 0.85 -> "85%")
 */
export function fmtPct(val: number): string {
	return `${Math.round(val * 100)}%`;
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
