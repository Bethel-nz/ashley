import type { ToolRegistry } from "./registry";
import type { AshleyBridge } from "../bridge";

export function registerBuiltins(
  registry: ToolRegistry,
  bridge: AshleyBridge,
): void {
  registry.register({
    name: "get_date_time",
    description:
      "Returns the current local date and time. Only call when the user asks for the date or time.",
    input_schema: { type: "object", properties: {} },
    requiresApproval: false,
    execute: async () => ({
      date: new Date().toLocaleDateString(undefined, {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
      }),
      time: new Date().toLocaleTimeString(),
    }),
  });

  registry.register({
    name: "remember_fact",
    description:
      "Persist a fact about the user for future conversations. Call this whenever the user shares something meaningful about themselves — preferences, goals, personal details, or anything worth remembering long-term.",
    input_schema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description:
            "Short snake_case identifier, e.g. 'preferred_language' or 'job_title'",
        },
        value: {
          description: "The value to store — string, number, or boolean",
        },
      },
      required: ["key", "value"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const resp = await bridge.send({
        op: "upsert_fact",
        key: input.key,
        value: input.value,
      });
      return resp.ok ? { stored: true } : { stored: false, error: resp.error };
    },
  });
}
