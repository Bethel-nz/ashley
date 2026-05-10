import { useKeyboard, useTimeline } from "@opentui/solid";
import { Show, createSignal, onMount, For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { ChatPanel } from "./components/ChatPanel";
import { InputPanel } from "./components/InputPanel";
import { Inspector, TABS } from "./components/Inspector";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { useTui } from "./context";
import { fmtPct } from "./utils";

function LetterShimmer() {
	const text = "ASHLEY";
	const [opacities, setOpacities] = createSignal(text.split("").map(() => 1));
	const timeline = useTimeline({
		duration: 2000,
		loop: true,
		autoplay: true,
	});

	onMount(() => {
		text.split("").forEach((_, i) => {
			const start = (i / text.length) * 2000;
			timeline.add(
				{ opacity: 1 },
				{
					opacity: 0.2,
					duration: 400,
					ease: "easeInOutQuad",
					onUpdate: (anim) => {
						setOpacities((prev) => {
							const next = [...prev];
							next[i] = anim.targets[0].opacity;
							return next;
						});
					},
				},
				start
			);
			timeline.add(
				{ opacity: 0.2 },
				{
					opacity: 1,
					duration: 400,
					ease: "easeInOutQuad",
					onUpdate: (anim) => {
						setOpacities((prev) => {
							const next = [...prev];
							next[i] = anim.targets[0].opacity;
							return next;
						});
					},
				},
				start + 400
			);
		});
	});

	return (
		<box flexDirection="row">
			<For each={text.split("")}>
				{(char, i) => (
					<text color="#FFFFFF" style={{ opacity: opacities()[i()] }}>
						<b>{char}</b>
					</text>
				)}
			</For>
		</box>
	);
}

export function App() {
	const { state, actions } = useTui();

	useKeyboard((key) => {
		if (key.ctrl) {
			const char = key.name.toLowerCase();
			const tab = TABS.find((t) => t.label[0] === char);
			if (tab) {
				key.preventDefault();
				actions.setInspectorTab(tab.id as any);
			}
			
			if (char === "n") {
				key.preventDefault();
				actions.reset();
			}
		}
	});

	return (
		<box
			flexDirection="column"
			width="100%"
			height="100%"
			backgroundColor="#000000"
			position="relative"
		>
			{/* Top Status Line */}
			<box 
				flexDirection="row" 
				justifyContent="spaceBetween" 
				paddingX={1} 
				backgroundColor="#000000"
				borderBottom
				borderColor="#334155"
			>
				<box flexDirection="row" gap={1}>
					<LetterShimmer />
					<text color="#475569">{"|"}</text>
					<text color="#FFFFFF">{state.cwd}</text>
					<text color="#475569">{"|"}</text>
					<text color="#FFFFFF">{`turn ${state.turn}`}</text>
					<text color="#475569">{"|"}</text>
					<text color="#FFFFFF">{state.model}</text>
				</box>
				<box flexDirection="row" gap={2}>
					<box flexDirection="row">
						<text color="#64748B" attributes={TextAttributes.DIM}>{"EU="}</text>
						<text color="#FFFFFF">{fmtPct(state.metrics.eu)}</text>
					</box>
					<box flexDirection="row">
						<text color="#64748B" attributes={TextAttributes.DIM}>{"val="}</text>
						<text color="#FFFFFF">{fmtPct(state.metrics.valence)}</text>
					</box>
					<box flexDirection="row">
						<text color="#64748B" attributes={TextAttributes.DIM}>{"aro="}</text>
						<text color="#FFFFFF">{fmtPct(state.metrics.arousal)}</text>
					</box>
					<box flexDirection="row">
						<text color="#64748B" attributes={TextAttributes.DIM}>{"C_int="}</text>
						<text color="#FFFFFF">{state.metrics.cInt.toFixed(2)}</text>
					</box>
				</box>
			</box>

			{/* REPL (Top 50%) */}
			<box flexDirection="column" flexBasis="50%" borderBottom borderColor="#FFFFFF">
				<ChatPanel />
				<InputPanel />
			</box>

			{/* Inspector (Bottom 50%) */}
			<box flexDirection="column" flexBasis="50%">
				<Inspector />
			</box>

			{/* Bottom Keybar */}
			<box 
				flexDirection="row" 
				justifyContent="spaceBetween" 
				paddingX={1} 
				backgroundColor="#000000"
				borderTop
				borderColor="#334155"
			>
				<box flexDirection="row" gap={2}>
					{TABS.map(t => (
						<box flexDirection="row" gap={1}>
							<text color="#64748B" attributes={TextAttributes.DIM}>{`^${t.label[0]}`}</text>
							<text color="#FFFFFF">{t.label}</text>
						</box>
					))}
				</box>
				<box flexDirection="row" gap={2}>
					<text color="#64748B">{`idle in ${state.idle.nextFire}`}</text>
					<text color="#64748B">{`plan: 4/7`}</text>
					<text color="#FFFFFF" attributes={TextAttributes.BLINK}>{"█"}</text>
				</box>
			</box>

			<ApprovalDialog />
		</box>
	);
}
