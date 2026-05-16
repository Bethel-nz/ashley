import { FrameBufferRenderable, RGBA } from "@opentui/core";
import { extend } from "@opentui/solid";
import { createEffect, onMount } from "solid-js";
import { UI } from "./ui";

class SolidFrameBufferRenderable extends FrameBufferRenderable {
	constructor(ctx: any, options: any) {
		super(ctx, {
			...options,
			width: Number.isFinite(options?.width) ? options.width : 1,
			height: Number.isFinite(options?.height) ? options.height : 1,
		});
	}
}

extend({ frame_buffer: SolidFrameBufferRenderable });

const FILLED = RGBA.fromHex(UI.text);
const EMPTY = RGBA.fromHex(UI.border);
const BG = RGBA.fromHex(UI.panel);
const AXIS = RGBA.fromHex(UI.muted);
const FRAME = RGBA.fromHex(UI.muted);

function clamp(value: number, min = 0, max = 1) {
	return Math.max(min, Math.min(max, value));
}

function drawProgressBar(
	fb: FrameBufferRenderable["frameBuffer"],
	width: number,
	progress: number,
) {
	fb.setCell(0, 0, "[", FRAME, BG);
	fb.setCell(width + 1, 0, "]", FRAME, BG);
	const filled = Math.floor(width * clamp(progress));
	for (let i = 0; i < filled; i++) {
		fb.setCell(i + 1, 0, "█", FILLED, BG);
	}
	for (let i = filled; i < width; i++) {
		fb.setCell(i + 1, 0, "░", EMPTY, BG);
	}
}

function drawSignedProgressBar(
	fb: FrameBufferRenderable["frameBuffer"],
	width: number,
	value: number,
) {
	fb.setCell(0, 0, "[", FRAME, BG);
	fb.setCell(width + 1, 0, "]", FRAME, BG);
	for (let i = 0; i < width; i++) {
		fb.setCell(i + 1, 0, "░", EMPTY, BG);
	}

	const center = Math.floor(width / 2);
	fb.setCell(center + 1, 0, "│", AXIS, BG);

	const magnitude = Math.min(center, Math.round(Math.abs(clamp(value, -1, 1)) * center));
	if (value >= 0) {
		for (let i = center + 1; i <= Math.min(width - 1, center + magnitude); i++) {
			fb.setCell(i + 1, 0, "█", FILLED, BG);
		}
		return;
	}

	for (let i = Math.max(0, center - magnitude); i < center; i++) {
		fb.setCell(i + 1, 0, "█", FILLED, BG);
	}
}

export function FrameProgress(props: {
	value: number;
	width?: number;
	signed?: boolean;
}) {
	let canvas: FrameBufferRenderable | undefined;
	const width = () => Math.max(1, Math.floor(props.width ?? 18));

	const draw = () => {
		if (!canvas) return;
		const w = width();
		const totalWidth = w + 2;
		if (canvas.frameBuffer.width !== totalWidth || canvas.frameBuffer.height !== 1) {
			canvas.frameBuffer.resize(totalWidth, 1);
		}
		if (props.signed) {
			drawSignedProgressBar(canvas.frameBuffer, w, props.value);
		} else {
			drawProgressBar(canvas.frameBuffer, w, props.value);
		}
		canvas.requestRender();
	};

	onMount(draw);
	createEffect(draw);

	return (
		<frame_buffer
			ref={(ref: FrameBufferRenderable) => {
				canvas = ref;
				draw();
			}}
			width={width() + 2}
			height={1}
		/>
	);
}
