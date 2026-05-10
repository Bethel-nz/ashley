import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTui } from "../../context";
import { padR } from "../../utils";

export function PlanTab() {
	const { state } = useTui();
	const p = state.currentPlan;

	const glyph = (st: string) => {
		switch (st) {
			case "done": return "●";
			case "running": return "◔";
			case "skipped": return "×";
			case "failed": return "!";
			default: return "○";
		}
	};

	return (
		<box flexDirection="row" gap={4}>
			{/* Left Column: Plan Steps */}
			<box flexDirection="column" flexBasis="60%">
				<text color="#64748B" attributes={TextAttributes.DIM}>
					{`plan ${p.id} · ${p.title}`}
				</text>
				<For each={p.steps}>
					{(st) => (
						<box flexDirection="row" gap={1}>
							<text color={st.status === "running" ? "#FFFFFF" : "#64748B"}>
								{glyph(st.status)}
							</text>
							<text color="#64748B" attributes={st.status === "skipped" ? TextAttributes.STRIKETHROUGH : TextAttributes.DIM}>
								{padR(st.id, 4)}
							</text>
							<text color="#FFFFFF"><b>{padR(st.tool, 22)}</b></text>
							<text color="#64748B" attributes={TextAttributes.DIM}>{padR(st.args, 36)}</text>
							
							<Show when={st.deps.length > 0} fallback={<text color="#475569" attributes={TextAttributes.DIM}>{"  (root)"}</text>}>
								<text color="#475569" attributes={TextAttributes.DIM}>{`  ← ${st.deps.join(",")}`}</text>
							</Show>

							<Show when={st.ms}>
								<text color="#475569" attributes={TextAttributes.DIM}>{`  ${st.ms}ms`}</text>
							</Show>

							<Show when={st.status === "running"}>
								<text color="#FFFFFF" attributes={TextAttributes.BLINK}>{"  █"}</text>
							</Show>

							<Show when={st.status === "skipped"}>
								<text color="#475569" attributes={TextAttributes.DIM}>{` (${st.reason})`}</text>
							</Show>
						</box>
					)}
				</For>
			</box>

			{/* Right Column: ASCII DAG */}
			<box flexDirection="column" flexBasis="40%">
				<text color="#64748B" attributes={TextAttributes.DIM}>{"dag (top-down)"}</text>
				<box flexDirection="column" gap={0}>
					<text color="#FFFFFF">{`
  s1 find_file
  │  ● 120ms → [3 hits]
  ├──────────┐
  │          ↓
  s2 read_file       s3 search_chats
  ● 46ms             ● 310ms → 7 ep
  │                  │
  └─────┐   ┌────┘
        ↓   ↓
       s4 read_file      ◔ streaming…
        │
        ↓
       s5 evaluate    ○ pending
        │
        ↓
       s6 write_file  ○ pending
        │
        ↓
       s7 notify      × skipped
        `}</text>
				</box>
			</box>
		</box>
	);
}
