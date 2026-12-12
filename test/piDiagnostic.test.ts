import assert from "node:assert/strict";
import { test } from "node:test";
import { awaitCommandAndSettlement, createSettlementGate } from "../src/models/piDiagnostic";

test("a rejected prompt cancels its pending settlement without an unhandled rejection", async () => {
	const gate = createSettlementGate();
	const wait = { promise: gate.promise, cancel: () => gate.finish("cancelled") };
	await assert.rejects(awaitCommandAndSettlement(Promise.reject(new Error("prompt failed")), wait), /prompt failed/);
	assert.equal(await gate.promise, "cancelled");
});

test("a fast child exit resolves settlement even when it happens before the caller awaits", async () => {
	const gate = createSettlementGate();
	gate.finish("process-exit");
	const [, outcome] = await awaitCommandAndSettlement(Promise.resolve("accepted"), { promise: gate.promise, cancel: () => gate.finish("cancelled") });
	assert.equal(outcome, "process-exit");
});

test("a cancelled settlement wait resolves once and ignores later exit notifications", async () => {
	const gate = createSettlementGate();
	gate.finish("cancelled");
	gate.finish("process-exit");
	assert.equal(await gate.promise, "cancelled");
});
