import { createSignal, onCleanup } from "solid-js";
import { useRenderer } from "@opentui/solid";
import { UI } from "./ui";

const LIVE_FRAMES = ["▘", "▝", "▗", "▖"] as const;

export function RendererLiveBadge() {
	const renderer = useRenderer();
	const [frame, setFrame] = createSignal(0);

	const timer = setInterval(() => {
		setFrame((value) => (value + 1) % 10_000);
	}, 180);
	onCleanup(() => clearInterval(timer));

	const liveCount = () => renderer.liveRequestCount;
	const control = () => renderer.currentControlState;
	const liveGlyph = () => liveCount() > 0 ? LIVE_FRAMES[frame() % LIVE_FRAMES.length] : " ";
	const color = () => control() === "live" || liveCount() > 0 ? UI.good : UI.faint;

	return (
		<box flexDirection="row" gap={1}>
			<text fg={UI.faint}>{"|"}</text>
			<text fg={color()}>
				<strong>{control()}</strong>
			</text>
			<text fg={liveCount() > 0 ? UI.good : UI.muted}>{`${liveCount()}${liveGlyph()}`}</text>
		</box>
	);
}
