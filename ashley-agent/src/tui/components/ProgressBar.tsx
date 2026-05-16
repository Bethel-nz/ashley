import { createMemo } from "solid-js";
import { UI } from "./ui";

export function ProgressBar(props: { progress: number; width: number; color?: string }) {
	const display = createMemo(() => {
		const filled = Math.round(Math.max(0, Math.min(1, props.progress)) * props.width);
		return `[${"█".repeat(filled)}${" ".repeat(props.width - filled)}]`;
	});

	return <text fg={props.color ?? UI.text}>{display()}</text>;
}
