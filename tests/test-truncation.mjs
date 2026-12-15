// Tests for the deterministic build-time transformations (ai-manager-truncation.mjs).
//
// The passes live in a pure, importable helper (no DOM/network deps), so these tests
// exercise the REAL production code — not a mirror. This mirrors the architecture note
// on test-cull-history.mjs: ai-manager-history.mjs itself isn't plain-node-importable,
// but the extracted transforms are.
//
// Run: node --test tests/test-truncation.mjs
//
// Coverage:
//   (a) CoT-4: old model turns lose `thought`, the most recent 4 keep it.
//   (b) old create_file / edit_file call arguments collapsed — id/name/path survive,
//       response confirmation untouched; string-arguments handled.
//   (c) old raw web_fetch response collapsed; summary/line fetches of the same URL left.
//   (e) run_command / user / model prose / read_file / search_files never touched.
//   (d) idempotent + byte-stable (second build byte-identical).
//   (f) the local tokenCount is refreshed for mutated turns (open decision 3).

import test from "node:test";
import assert from "node:assert/strict";
import { applyDeterministicTransforms } from "../app/js/ai-manager-truncation.mjs";

// ── fixture builders ────────────────────────────────────────────────────────
// A model turn is emitted as { role:"model", content, thought?, toolCalls? }.
const modelTurn = (content, extra = {}) => ({ role: "model", content, ...extra });
// A tool_response turn is the turn immediately AFTER the model turn that called tools.
const toolResponse = (content) => ({ type: "tool_response", content });
const toolCall = (id, name, args) => ({ id, type: "function", functionCall: { name, args } });

// estimateTokens stub: deterministic function of the message's byte content.
const fakeEstimateTokens = (msgs) => {
	let n = 0;
	for (const m of msgs) {
		const s = JSON.stringify(m);
		n += s ? Math.ceil(s.length / 4) : 0;
	}
	return n;
};

// A history with 6 model turns (so oldCut = index of the 3rd-from-... , i.e. turns 0..(k-4)
// are "old"). Build it as a flat sequence of model + tool_response turns.
function buildHistory({ isReasoning } = {}) {
	const h = [];
	// 6 model turns, each paired with a tool_response. Old = the first N-4 model turns.
	for (let k = 0; k < 6; k++) {
		h.push(modelTurn(`model prose ${k}`, {
			thought: isReasoning ? `thought ${k} ` + "x".repeat(40) : undefined,
			tokenCount: 999,
			toolCalls: [
				toolCall(`call_c${k}`, "create_file", { path: `/f/k-${k}.js`, content: `CREATE_BODY_${k} ` + "c".repeat(120) }),
				toolCall(`call_e${k}`, "edit_file", { path: `/f/k-${k}.js`, search: `OLD_${k} ` + "s".repeat(60), replace: `NEW_${k} ` + "r".repeat(60) })
			]
		}));
		h.push(toolResponse(
			`[Tool Response: create_file /f/k-${k}.js]\nCreated /f/k-${k}.js (256 bytes)\n\n---\n\n[Tool Response: edit_file /f/k-${k}.js]\nEdited /f/k-${k}.js`
		));
	}
	return h;
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const snapshot = (h) => JSON.stringify(h);

// ── (a) CoT-4 thought strip ─────────────────────────────────────────────────
test("CoT-4: old model turns lose thought, recent-4 keep it (reasoning models only)", () => {
	const h = buildHistory({ isReasoning: true });
	const before = h.map(m => m.thought);
	// 6 model turns, at history indices 0,2,4,6,8,10. Most recent 4 (8,6,4... wait, by array
	// position the most recent 4 model turns are indices 10,8,6,4). Old = 0,2.
	applyDeterministicTransforms(h, { isReasoning: true, estimateTokens: fakeEstimateTokens });
	// old model turns (history idx 0 and 2) → thought cleared
	assert.equal(h[0].thought, "");
	assert.equal(h[2].thought, "");
	// recent 4 model turns (history idx 4,6,8,10) → thought preserved
	assert.equal(h[4].thought, before[4]);
	assert.equal(h[6].thought, before[6]);
	assert.equal(h[8].thought, before[8]);
	assert.equal(h[10].thought, before[10]);
});

test("CoT-4: non-reasoning models are untouched for the thought strip", () => {
	// Non-reasoning models strip XML thoughts elsewhere; the thought field isn't used,
	// so isReasoning:false must not touch any `thought`.
	const h = buildHistory({ isReasoning: false });
	const before = snapshot(h);
	// give them a thought to prove it's left alone when not reasoning
	for (const m of h) if (m.role === "model" && m.thought === undefined) m.thought = `t ${m.content}`;
	const thoughtsBefore = h.map(m => m.thought);
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	assert.deepEqual(h.map(m => m.thought), thoughtsBefore);
});

// ── (b) create_file / edit_file call-arg collapse ───────────────────────────
test("old create_file call args collapse (path kept, content omitted), recent kept", () => {
	const h = buildHistory();
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });

	const oldCreate = h[0].toolCalls.find(tc => tc.functionCall.name === "create_file");
	assert.equal(oldCreate.functionCall.args.path, "/f/k-0.js");           // path kept
	assert.match(oldCreate.functionCall.args.content, /content omitted/);   // body collapsed
	assert.equal(oldCreate.id, "call_c0");                                   // pairing id intact
	assert.equal(oldCreate.functionCall.name, "create_file");                // name intact

	// a recent create_file (last model turn, history idx 10) is untouched
	const recentCreate = h[10].toolCalls.find(tc => tc.functionCall.name === "create_file");
	assert.match(recentCreate.functionCall.args.content, /CREATE_BODY_5/);
});

test("old edit_file call args collapse (path kept, search/replace [collapsed])", () => {
	const h = buildHistory();
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	const oldEdit = h[0].toolCalls.find(tc => tc.functionCall.name === "edit_file");
	assert.equal(oldEdit.functionCall.args.path, "/f/k-0.js");
	assert.equal(oldEdit.functionCall.args.search, "[collapsed]");
	assert.equal(oldEdit.functionCall.args.replace, "[collapsed]");
});

test("edit_file with edits[] array collapses each entry", () => {
	const h = [
		modelTurn("m", { toolCalls: [toolCall("c", "edit_file", { path: "/a.js", edits: [{ search: "X", replace: "Y" }, { search: "P", replace: "Q" }] })] }),
		toolResponse("[Tool Response: edit_file /a.js]\nEdited /a.js")
		// pad with 4 recent model turns so the first is "old"
	];
	for (let i = 0; i < 4; i++) { h.push(modelTurn(`r${i}`), toolResponse("ok")); }
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	const e = h[0].toolCalls[0].functionCall.args;
	assert.equal(e.path, "/a.js");
	assert.equal(e.edits[0].search, "[collapsed]");
	assert.equal(e.edits[0].replace, "[collapsed]");
	assert.equal(e.edits[1].search, "[collapsed]");
});

test("create_file with string (JSON) arguments is handled", () => {
	// arguments as a raw JSON string (pre-parse form)
	const h = [
		modelTurn("m", { toolCalls: [{ id: "c", type: "function", functionCall: { name: "create_file", args: JSON.stringify({ path: "/s.js", content: "BODY".repeat(20) }) } }] }),
		toolResponse("[Tool Response: create_file /s.js]\nCreated /s.js")
	];
	for (let i = 0; i < 4; i++) { h.push(modelTurn(`r${i}`), toolResponse("ok")); }
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	const a = h[0].toolCalls[0].functionCall.args;
	// collapsed into an object now
	assert.equal(typeof a, "object");
	assert.equal(a.path, "/s.js");
	assert.match(a.content, /content omitted/);
});

// ── (c) web_fetch raw response collapse ─────────────────────────────────────
test("old raw web_fetch response collapsed; summary fetch of same URL left", () => {
	// old model turn: one raw fetch + one summary fetch of the same URL, in ONE response.
	const rawBody = "RAW " + "R".repeat(200);
	const summaryBody = "SUMMARY " + "S".repeat(80);
	const h = [
		modelTurn("m", { toolCalls: [
			toolCall("w1", "web_fetch", { url: "https://x/1", no_summary: true }),
			toolCall("w2", "web_fetch", { url: "https://x/1" }) // summary (no no_summary)
		] }),
		toolResponse(
			`[Tool Response: web_fetch https://x/1 (raw)]\n\n${rawBody}\n\n---\n\n[Tool Response: web_fetch https://x/1]\n\n${summaryBody}`
		)
	];
	for (let i = 0; i < 4; i++) { h.push(modelTurn(`r${i}`), toolResponse("ok")); }
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });

	const resp = h[1].content;
	assert.match(resp, /content omitted — re-fetch/); // raw body collapsed
	assert.match(resp, /SUMMARY S/);                  // summary body left
	assert.doesNotMatch(resp, /RAW R/);
	// header of the raw chunk still present (anchored)
	assert.match(resp, /^\[Tool Response: web_fetch https:\/\/x\/1 \(raw\)\]/m);
});

test("web_fetch raw response: summary fetch of a DIFFERENT url also untouched", () => {
	const h = [
		modelTurn("m", { toolCalls: [toolCall("w1", "web_fetch", { url: "https://a/1", no_summary: true })] }),
		toolResponse(`[Tool Response: web_fetch https://a/1 (raw)]\n\n${"A".repeat(150)}\n\n---\n\n[Tool Response: web_fetch https://a/2]\n\n${"B".repeat(50)}`)
	];
	for (let i = 0; i < 4; i++) { h.push(modelTurn(`r${i}`), toolResponse("ok")); }
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	assert.match(h[1].content, /content omitted — re-fetch/);
	assert.match(h[1].content, /B{50}/); // other URL's response left
});

// ── (e) never-truncate list ─────────────────────────────────────────────────
test("run_command output is never truncated", () => {
	const big = "CMD " + "Z".repeat(300);
	const h = [
		modelTurn("m", { toolCalls: [toolCall("r", "run_command", { command: "make test" })] }),
		toolResponse(`[Tool Response: run_command]\n\n${big}`)
	];
	for (let i = 0; i < 4; i++) { h.push(modelTurn(`r${i}`), toolResponse("ok")); }
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	assert.match(h[1].content, /Z{300}/); // untouched
});

test("read_file output handled only by the dedup (truncation pass leaves it)", () => {
	const h = [
		modelTurn("m", { toolCalls: [toolCall("rf", "read_file", { path: "/x.js", startLine: 1, lineCount: 10 })] }),
		toolResponse(`[Tool Response: read_file /x.js 1-10]\n${"L".repeat(200)}`)
	];
	for (let i = 0; i < 4; i++) { h.push(modelTurn(`r${i}`), toolResponse("ok")); }
	// The truncation pass must NOT touch read_file content — that's the dedup's job.
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	assert.match(h[1].content, /L{200}/);
});

test("user turns and model prose are never touched", () => {
	const h = [
		{ role: "user", content: "USER " + "u".repeat(200) },
		modelTurn("PROSE " + "p".repeat(200), { thought: "th" }),
		toolResponse("ok")
	];
	for (let i = 0; i < 4; i++) { h.push(modelTurn(`r${i}`), toolResponse("ok")); }
	const userBefore = h[0].content, modelProse = h[1].content;
	applyDeterministicTransforms(h, { isReasoning: true, estimateTokens: fakeEstimateTokens });
	assert.equal(h[0].content, userBefore);
	assert.equal(h[1].content, modelProse); // prose kept even though old
});

// ── (d) idempotency / byte-stability ────────────────────────────────────────
test("pass is idempotent: a second build is byte-identical", () => {
	const a = clone(buildHistory({ isReasoning: true }));
	const b = clone(a);
	applyDeterministicTransforms(a, { isReasoning: true, estimateTokens: fakeEstimateTokens });
	const afterFirst = snapshot(a);
	applyDeterministicTransforms(a, { isReasoning: true, estimateTokens: fakeEstimateTokens }); // run again
	assert.equal(snapshot(a), afterFirst);
	// and building from the collapsed state equals building from scratch (stable)
	applyDeterministicTransforms(b, { isReasoning: true, estimateTokens: fakeEstimateTokens });
	assert.equal(snapshot(a), snapshot(b));
});

// ── (f) local tokenCount refreshed ──────────────────────────────────────────
test("create/edit collapse refreshes the model turn's local tokenCount, leaves short response confirmation (open decision 3)", () => {
	const h = buildHistory({ isReasoning: true });
	// set sentinels on the OLD model turn (h[0]) and its short-confirmation response (h[1])
	const modelSentinel = 99999, respSentinel = 4321;
	h[0].tokenCount = modelSentinel;
	h[1].tokenCount = respSentinel;
	applyDeterministicTransforms(h, { isReasoning: true, estimateTokens: fakeEstimateTokens });
	// the old model turn's tool-args shrank (create/edit bodies collapsed + thought stripped)
	// → its local tokenCount is refreshed to a smaller value
	assert.notEqual(h[0].tokenCount, modelSentinel);
	assert.ok(h[0].tokenCount < modelSentinel, "collapsed+stripped model turn should estimate smaller");
	// the short tool confirmation response is left alone (only raw web_fetch refreshes a
	// response turn) → its tokenCount is unchanged
	assert.equal(h[1].tokenCount, respSentinel);
});

test("raw web_fetch response collapse refreshes the response turn's tokenCount", () => {
	const h = [
		modelTurn("m", { toolCalls: [toolCall("w1", "web_fetch", { url: "https://x/1", no_summary: true })] }),
		toolResponse(`[Tool Response: web_fetch https://x/1 (raw)]\n\n${"R".repeat(300)}`)
	];
	h[0].tokenCount = 99999;
	h[1].tokenCount = 4321;
	for (let i = 0; i < 4; i++) { h.push(modelTurn(`r${i}`), toolResponse("ok")); }
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	// the response turn was mutated (raw body collapsed) → tokenCount refreshed smaller
	assert.notEqual(h[1].tokenCount, 4321);
	assert.ok(h[1].tokenCount < 4321, "collapsed web_fetch response should estimate smaller");
});

// ── edge: fewer than 4 model turns → nothing is "old" ───────────────────────
test("persisted (original) message objects are NOT mutated — shallow-copy safety", () => {
	// Mirror prepareMessagesForAI: it shallow-copies each message (one spread).
	// Nested toolCalls/functionCall are shared references with session.messages.
	// The pass must replace top-level message objects, never mutate nested shared state.
	const originals = buildHistory({ isReasoning: true });
	// capture the original nested arg objects before the pass
	const origCreateArgs = originals[0].toolCalls[0].functionCall.args;
	const origContent = origCreateArgs.content;
	const origThought = originals[0].thought;
	// shallow copy exactly as the production code does
	const copy = originals.map(m => ({ ...m }));
	applyDeterministicTransforms(copy, { isReasoning: true, estimateTokens: fakeEstimateTokens });
	// the LOCAL copy is transformed
	assert.equal(copy[0].toolCalls[0].functionCall.args.collapsed, true);
	assert.equal(copy[0].toolCalls[0].functionCall.args.content, "[content omitted — file on disk, re-read if needed]");
	assert.equal(copy[0].thought, "");
	// but the PERSISTED originals are untouched
	assert.equal(originals[0].toolCalls[0].functionCall.args, origCreateArgs, "original args object must be the same reference, unchanged");
	assert.equal(originals[0].thought, origThought, "original thought must be unchanged");
	assert.equal(origCreateArgs.content, origContent, "original content body must be intact");
	assert.ok(origCreateArgs.content.startsWith("CREATE_BODY_0"), "sanity: original body preserved verbatim");
});

test("with fewer than 4 model turns, nothing is old (no collapse)", () => {
	const h = [modelTurn("m", { toolCalls: [toolCall("c", "create_file", { path: "/a.js", content: "BODY" })] }), toolResponse("ok")];
	// pad with 2 more model turns = 3 total (< 4)
	h.push(modelTurn("r1"), toolResponse("ok"), modelTurn("r2"), toolResponse("ok"));
	const before = snapshot(h);
	applyDeterministicTransforms(h, { isReasoning: false, estimateTokens: fakeEstimateTokens });
	assert.equal(snapshot(h), before);
});
