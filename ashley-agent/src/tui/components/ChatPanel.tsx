import { For, Show, createMemo, createSignal, onCleanup } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useTui } from "../context";
import type { TuiMessage } from "../state";
import { truncate } from "../utils";
import { UI } from "./ui";

const SHIMMER_COLORS = [UI.text, UI.good, "#DDF7E5", UI.good] as const;

function roleLabel(role: TuiMessage["role"]) {
	if (role === "assistant") return "ashley";
	if (role === "user") return "you";
	if (role === "tool") return "tool";
	if (role === "phase") return "phase";
	return "system";
}

function roleColor(role: TuiMessage["role"]) {
	if (role === "assistant") return UI.good;
	if (role === "user") return UI.text;
	if (role === "tool") return UI.warn;
	if (role === "phase") return UI.muted;
	return UI.faint;
}

function MetaMessage(props: { msg: TuiMessage; width: number }) {
	const color = () => roleColor(props.msg.role);
	const text = () => props.msg.role === "phase" ? `[${props.msg.content}]` : props.msg.content;
	return (
		<box flexDirection="row" paddingX={2} marginBottom={1} gap={1}>
			<text fg={color()}>{roleLabel(props.msg.role).padStart(6)}</text>
			<text fg={UI.faint}>{"│"}</text>
			<text fg={color()}>
				<em>{truncate(text().replace(/\s+/g, " "), props.width)}</em>
			</text>
		</box>
	);
}

function splitActiveWord(content: string) {
	if (!content) return { before: "", active: "", after: "" };
	const trailing = content.match(/\s+$/)?.[0] ?? "";
	const base = trailing ? content.slice(0, -trailing.length) : content;
	const active = base.match(/\S+$/)?.[0] ?? "";
	if (!active) return { before: content, active: "", after: "" };
	return {
		before: base.slice(0, base.length - active.length),
		active,
		after: trailing,
	};
}

function ActiveAssistantText(props: { content: string }) {
	const [frame, setFrame] = createSignal(0);
	const parts = createMemo(() => splitActiveWord(props.content));
	const timer = setInterval(() => {
		setFrame((value) => (value + 1) % SHIMMER_COLORS.length);
	}, 120);
	onCleanup(() => clearInterval(timer));

	return (
		<text fg={UI.text} width="100%" wrapMode="char">
			{parts().before}
			<Show when={parts().active}>
				<span style={{ fg: SHIMMER_COLORS[frame()] }}>
					<strong>{parts().active}</strong>
				</span>
			</Show>
			{parts().after}
			<span style={{ fg: UI.good }}>{"▌"}</span>
		</text>
	);
}

function ConversationMessage(props: { msg: TuiMessage; width: number; active?: boolean }) {
	const labelWidth = () => (props.width < 74 ? 6 : 8);
	const isAssistant = () => props.msg.role === "assistant";

	return (
		<box flexDirection="row" width="100%" paddingX={2} marginBottom={1} gap={1}>
			<box width={labelWidth()} flexDirection="column" alignItems="flex-end">
				<text fg={roleColor(props.msg.role)}>
					<strong>{roleLabel(props.msg.role)}</strong>
				</text>
			</box>
			<text fg={isAssistant() ? UI.good : UI.faint}>{"│"}</text>
			<box flexDirection="column" flexGrow={1} paddingLeft={1}>
				<Show
					when={isAssistant() && props.active}
					fallback={
						<text fg={UI.text} width="100%" wrapMode="word">
							{props.msg.content || " "}
						</text>
					}
				>
					<ActiveAssistantText content={props.msg.content} />
				</Show>
			</box>
		</box>
	);
}

export function ChatPanel() {
	const { state } = useTui();
	const dims = useTerminalDimensions();
	const width = createMemo(() => dims().width);

	return (
		<scrollbox
			flexDirection="column"
			width="100%"
			flexBasis={0}
			flexGrow={1}
			minHeight={0}
			stickyScroll
			stickyStart="bottom"
			viewportCulling={false}
			gap={0}
			backgroundColor={UI.bg}
			rootOptions={{ backgroundColor: UI.bg }}
			wrapperOptions={{ backgroundColor: UI.bg }}
			viewportOptions={{ backgroundColor: UI.bg }}
			contentOptions={{ backgroundColor: UI.bg }}
		>
			<box height={1} />
			<For each={state.messages}>
				{(msg, index) => (
					<Show
						when={msg.role === "assistant" || msg.role === "user"}
						fallback={<MetaMessage msg={msg} width={Math.max(20, width() - 16)} />}
					>
						<ConversationMessage
							msg={msg}
							width={width()}
							active={state.isGenerating && index() === state.messages.length - 1 && msg.role === "assistant"}
						/>
					</Show>
				)}
			</For>
		</scrollbox>
	);
}
