import type { JSX } from "solid-js";

export const UI = {
	bg: "#000000",
	panel: "#111111",
	panelRaised: "#1A1A1A",
	border: "#2A2A2A",
	borderSoft: "#202020",
	text: "#FFFFFF",
	muted: "#8A8A8A",
	faint: "#4A4A4A",
	good: "#BDECCB",
	warn: "#F2D27B",
	bad: "#F1A19A",
} as const;

export function SectionTitle(props: {
	title: string;
	meta?: string;
	right?: JSX.Element;
}) {
	return (
		<box flexDirection="row" alignItems="center" marginBottom={1}>
			<text fg={UI.text}>
				<strong>{props.title}</strong>
			</text>
			<box flexGrow={1} />
			{props.right ? <box marginRight={props.meta ? 1 : 0}>{props.right}</box> : null}
			{props.meta ? (
				<text fg={UI.muted}>
					<em>{props.meta}</em>
				</text>
			) : null}
		</box>
	);
}

export function EmptyState(props: { children: JSX.Element }) {
	return (
		<box border borderColor={UI.borderSoft} paddingX={1} paddingY={0}>
			<text fg={UI.muted}>
				<em>{props.children}</em>
			</text>
		</box>
	);
}

export function KeyHint(props: { combo: string; label: string }) {
	return (
		<box flexDirection="row" gap={1}>
			<text fg={UI.muted}>
				<strong>{props.combo}</strong>
			</text>
			<text fg={UI.text}>{props.label}</text>
		</box>
	);
}

export function StatPill(props: { label: string; value: string; tone?: "normal" | "good" | "warn" | "bad" }) {
	const color = () => {
		if (props.tone === "good") return UI.good;
		if (props.tone === "warn") return UI.warn;
		if (props.tone === "bad") return UI.bad;
		return UI.text;
	};

	return (
		<box flexDirection="row" gap={0} border borderColor={UI.borderSoft} paddingX={1}>
			<text fg={UI.muted}>{`${props.label} `}</text>
			<text fg={color()}>
				<strong>{props.value}</strong>
			</text>
		</box>
	);
}

export function StatusLight(props: { active?: boolean }) {
	return <text fg={props.active ? UI.good : UI.faint}>{props.active ? "●" : "○"}</text>;
}
