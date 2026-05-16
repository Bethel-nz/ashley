/**
 * Formats a number as a percentage string (e.g., 0.85 -> "85%")
 */
export function fmtPct(val: number): string {
	return `${Math.round(val * 100)}%`;
}

export function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, value));
}

export function truncate(str: string, length: number): string {
	if (length <= 0) return "";
	if (str.length <= length) return str;
	if (length <= 3) return ".".repeat(length);
	return `${str.slice(0, length - 3)}...`;
}

/**
 * Right-pads a string, truncating first so fixed-width rows stay fixed.
 */
export function padR(str: string, length: number): string {
	return truncate(str, length).padEnd(length);
}

/**
 * Left-pads a string, truncating first so fixed-width rows stay fixed.
 */
export function padL(str: string, length: number): string {
	return truncate(str, length).padStart(length);
}
