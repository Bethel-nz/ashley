import { afterEach, beforeEach, describe, expect, it } from "bun:test";

describe("Guardrails", () => {
	beforeEach(() => {
		delete process.env.ASHLEY_MAX_REACT_TURNS;
		delete process.env.ASHLEY_MAX_PLAN_STEPS;
		delete process.env.ASHLEY_MAX_STEP_RETRIES;
		delete process.env.ASHLEY_STEP_TIMEOUT_MS;
		delete process.env.ASHLEY_MAX_EVAL_PASSES;
		delete process.env.ASHLEY_EVAL_ENABLED;
		delete process.env.ASHLEY_REFLECTIVE_ENABLED;
	});

	afterEach(() => {
		delete process.env.ASHLEY_MAX_REACT_TURNS;
		delete process.env.ASHLEY_EVAL_ENABLED;
		delete process.env.ASHLEY_REFLECTIVE_ENABLED;
	});

	it("returns defaults when no env vars set", () => {
		const { getGuardrails } = require("../guardrails");
		const g = getGuardrails();
		expect(g.maxReactTurns).toBe(12);
		expect(g.maxPlanSteps).toBe(20);
		expect(g.maxStepRetries).toBe(2);
		expect(g.stepTimeoutMs).toBe(30_000);
		expect(g.maxEvalPasses).toBe(2);
		expect(g.evalEnabled).toBe(true);
		expect(g.reflectiveEnabled).toBe(true);
	});

	it("reads integer overrides from env vars", () => {
		process.env.ASHLEY_MAX_REACT_TURNS = "5";
		process.env.ASHLEY_MAX_PLAN_STEPS = "10";
		process.env.ASHLEY_MAX_STEP_RETRIES = "3";
		process.env.ASHLEY_STEP_TIMEOUT_MS = "5000";
		process.env.ASHLEY_MAX_EVAL_PASSES = "1";
		const { getGuardrails } = require("../guardrails");
		const g = getGuardrails();
		expect(g.maxReactTurns).toBe(5);
		expect(g.maxPlanSteps).toBe(10);
		expect(g.maxStepRetries).toBe(3);
		expect(g.stepTimeoutMs).toBe(5000);
		expect(g.maxEvalPasses).toBe(1);
	});

	it("reads bool overrides — false disables", () => {
		process.env.ASHLEY_EVAL_ENABLED = "false";
		process.env.ASHLEY_REFLECTIVE_ENABLED = "0";
		const { getGuardrails } = require("../guardrails");
		const g = getGuardrails();
		expect(g.evalEnabled).toBe(false);
		expect(g.reflectiveEnabled).toBe(false);
	});

	it("treats non-false string as true for bool vars", () => {
		process.env.ASHLEY_EVAL_ENABLED = "1";
		process.env.ASHLEY_REFLECTIVE_ENABLED = "yes";
		const { getGuardrails } = require("../guardrails");
		const g = getGuardrails();
		expect(g.evalEnabled).toBe(true);
		expect(g.reflectiveEnabled).toBe(true);
	});

	it("falls back to default for invalid int", () => {
		process.env.ASHLEY_MAX_REACT_TURNS = "not-a-number";
		const { getGuardrails } = require("../guardrails");
		const g = getGuardrails();
		expect(g.maxReactTurns).toBe(12);
	});
});
