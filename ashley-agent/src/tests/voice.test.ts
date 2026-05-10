import { describe, expect, it } from "bun:test";
import { SpeechRouter } from "../voice/speech-router";
import { detectWakePhrase, normalizeSpeechText } from "../voice/wake";

describe("voice wake detection", () => {
	it("detects hey ashley and extracts the remaining command", () => {
		const match = detectWakePhrase("Hey Ashley, what am I working on?", [
			"hey ashley",
			"hey ash",
		]);

		expect(match?.phrase).toBe("hey ashley");
		expect(match?.remainingText).toBe("what am i working on");
	});

	it("normalizes punctuation and casing", () => {
		expect(normalizeSpeechText("HEY, Ash!!")).toBe("hey ash");
	});
});

describe("speech router", () => {
	it("speaks short answers", () => {
		const decision = new SpeechRouter(100).decide("Short answer.");

		expect(decision.mode).toBe("speak");
		expect(decision.reason).toBe("within_budget");
	});

	it("clips long answers for budget", () => {
		const decision = new SpeechRouter(40).decide(
			"This is sentence one. This is sentence two. This is sentence three.",
		);

		expect(decision.mode).toBe("speak");
		expect(decision.reason).toBe("clipped_for_budget");
		expect(decision.text.length).toBeLessThan(80);
	});
});
