// Inline text-based progress bar matching the inspector's `[bar()]` style.
// Black-and-white, bracketed, optional percent and label. Uses partial-block
// characters for 8× sub-cell precision so animation stays smooth.
//
// Why not FrameBuffer? For a flat block-character bar, plain <text> is faster
// (no buffer allocation per draw), simpler (Solid handles reactivity directly),
// and inherits the parent's achromatic palette automatically.
//
// Usage:
//   <ProgressBar value={0.42} width={18} />              → [██████▌      ]
//   <ProgressBar value={signal()} width={20} percent />  → [████████▌    ] 42%
//   <ProgressBar value={0.7} width={14} label="loading" />

const PARTIAL_BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const;
const FULL_BLOCK = "█";
const EMPTY_BLOCK = "░";

function makeBar(value: number, width: number): string {
	const v = Math.max(0, Math.min(1, value));
	// Map to 8×width discrete steps for sub-cell precision.
	const totalEighths = Math.floor(width * 8 * v);
	const fullCells = Math.floor(totalEighths / 8);
	const partial = totalEighths % 8;

	let bar = FULL_BLOCK.repeat(fullCells);
	if (partial > 0 && fullCells < width) {
		bar += PARTIAL_BLOCKS[partial];
	}
	const remaining = width - fullCells - (partial > 0 ? 1 : 0);
	bar += EMPTY_BLOCK.repeat(Math.max(0, remaining));
	return bar;
}

interface ProgressBarProps {
	/** Progress value, 0..1. Clamped automatically. */
	value: number;
	/** Width of the bar interior in cells (excludes the brackets). */
	width: number;
	/** Optional label drawn before the bar, e.g. "loading". */
	label?: string;
	/** When true, append " 42%" after the closing bracket. */
	percent?: boolean;
	/** Override foreground color. Defaults to bright white. */
	color?: string;
}

export function ProgressBar(props: ProgressBarProps) {
	// Solid auto-tracks props.value because we read it inside JSX.
	const display = () => {
		const bar = makeBar(props.value, props.width);
		const prefix = props.label ? `${props.label} ` : "";
		const suffix = props.percent
			? ` ${Math.round(Math.max(0, Math.min(1, props.value)) * 100)
					.toString()
					.padStart(2)}%`
			: "";
		return `${prefix}[${bar}]${suffix}`;
	};
	return <text color={props.color ?? "#E5E5E5"}>{display()}</text>;
}
