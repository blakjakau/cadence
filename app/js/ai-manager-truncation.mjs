// Deterministic build-time context transformations.
//
// Pure, importable (no DOM/network dependencies) so it can be unit-tested
// directly. Called once per turn from prepareMessagesForAI, sequenced BEFORE the
// window precompute, on the LOCAL chatHistory copy only — persisted session.messages
// is never touched.
//
// Two passes share a single "recent-4" boundary (the most recent 4 model turns by
// array position are "recent"; everything before is "old"). Keying both on the same
// boundary means the outgoing context's cache prefix shifts by at most one turn per
// cycle — a bounded, accepted invalidation cliff, not a permanent cost.
//
//   • CoT-4 thought strip (reasoning models only): an old turn's `thought` is dropped
//     so it is not re-sent. Thoughts are non-load-bearing for re-reading one's own
//     prior work; the visible `content` (the model's conclusions) always stays.
//   • Tiered tool-activity truncation (any model): an old turn's create_file/
//     edit_file CALL ARGUMENTS (the big body) are collapsed, and any raw web_fetch
//     RESPONSE body is collapsed. Call ids/names/paths survive so the
//     model↔tool pairing anchors are intact. The short tool confirmations are left.
//
// run_command output, user turns, and model prose are NEVER touched. The passes are
// idempotent and byte-stable: an identical persisted history yields identical outgoing
// bytes (cache-neutral on rebuild).
//
// @param {Array} chatHistory local copy of the outgoing messages, mutated in place.
// @param {{isReasoning?: boolean, estimateTokens?: (msgs: Array) => number}} opts
//   isReasoning: run the CoT-4 thought strip (reasoning models only).
//   estimateTokens: fn(msgs) → estimated tokens; used to refresh a mutated turn's
//     local tokenCount so downstream window math stays accurate (open decision 3:
//     we re-estimate, improving on the pre-existing read-file dedup which leaves it
//     stale). A no-op/throw here is tolerated — the tokenCount just stays as-is.
export function applyDeterministicTransforms(chatHistory, { isReasoning = false, estimateTokens = null } = {}) {
	if (!Array.isArray(chatHistory) || chatHistory.length === 0) return chatHistory;

	const isModelTurn = (m) => m && (m.role === "model" || m.type === "model");

	// ── Shared recent-4 boundary ──────────────────────────────────────────
	// Most recent 4 model turns (by array position) are "recent"; everything before
	// the 4th-from-last model turn is "old". Both passes below key on isOld().
	const modelIdx = [];
	for (let i = 0; i < chatHistory.length; i++) if (isModelTurn(chatHistory[i])) modelIdx.push(i);
	const oldCut = modelIdx.length > 4 ? modelIdx[modelIdx.length - 4] : -1; // msgs before this index are "old"
	const isOld = (i) => i < oldCut;

	// Refresh a mutated turn's LOCAL tokenCount so the window precompute below is
	// accurate. Persisted session.messages tokenCount is untouched.
	const reEstimate = (i) => {
		if (typeof estimateTokens !== "function") return;
		try { chatHistory[i].tokenCount = estimateTokens([chatHistory[i]]); } catch (_) { /* keep existing */ }
	};

	// ── Part 1: CoT-4 thought strip (reasoning models only) ───────────────
	if (isReasoning) {
		for (let i = 0; i < chatHistory.length; i++) {
			const msg = chatHistory[i];
			if (isOld(i) && isModelTurn(msg) && msg.thought) {
				msg.thought = "";
				reEstimate(i);
			}
		}
	}

	// ── Part 2: tiered tool-activity truncation (any model) ───────────────
	const createMarker = "[content omitted — file on disk, re-read if needed]";
	const webFetchMarker = "[content omitted — re-fetch URL if needed]";
	const parseArgs = (a) => (typeof a === "string" ? (a ? (JSON.parse(a) || {}) : {}) : (a || {}));
	const isCollapsedArgs = (a) => !!(a && (a.collapsed === true || a.search === "[collapsed]" || a.content === createMarker));
	// Both collapse fns are NON-MUTATING: they return a fresh object. This matters because
	// when the input `a` is already an object it IS the shared nested reference with the
	// persisted session.messages — mutating it in place would corrupt the persisted history.
	// (Only string inputs are re-parsed, and JSON.parse already yields a fresh object, so the
	// spread below is a no-op clone for strings and a real clone for objects.)
	const collapseCreateArgs = (a) => {
		const c = { ...(typeof a === "string" ? parseArgs(a) : (a || {})) };
		c.collapsed = true;
		if (typeof c.content === "string" && c.content.length > 0) c.content = createMarker;
		return c;
	};
	const collapseEditArgs = (a) => {
		const c = { ...(typeof a === "string" ? parseArgs(a) : (a || {})) };
		c.collapsed = true;
		if (typeof c.search === "string") c.search = "[collapsed]";
		if (typeof c.replace === "string") c.replace = "[collapsed]";
		if (Array.isArray(c.edits)) c.edits = c.edits.map(e => ({
			...e,
			...(e && typeof e.search === "string" ? { search: "[collapsed]" } : null),
			...(e && typeof e.replace === "string" ? { replace: "[collapsed]" } : null),
		}));
		return c;
	};
	const isRawWebFetchCall = (args) => !!(args && (args.no_summary === true || args.noSummary === true));

	// Collapse the response body of an old model turn's raw (no_summary) web_fetch calls.
	// Only raw fetches are collapsed — summary/line fetches are already bounded by the
	// tool. Each raw response is keyed by its URL (the header always carries it) and the
	// "(raw)" marker, so a summary/line fetch of the same URL is left alone.
	const collapseWebFetchRawResponses = (modelMsg) => {
		const rawCalls = (modelMsg.toolCalls || []).filter(tc => {
			const co = tc.functionCall || tc;
			const args = co.args || co.arguments || {};
			return (co.name || tc.name) === "web_fetch" && isRawWebFetchCall(args);
		});
		if (!rawCalls.length) return;
		const mi = chatHistory.indexOf(modelMsg);
		const resp = chatHistory[mi + 1];
		if (!resp || resp.type !== "tool_response" || !resp.content || typeof resp.content !== "string") return;
		let changed = false;
		const chunks = resp.content.split("\n\n---\n\n");
		for (const call of rawCalls) {
			const co = call.functionCall || call;
			const url = (co.arguments || co.args || {}).url || "";
			for (let ci = 0; ci < chunks.length; ci++) {
				const chunk = chunks[ci];
				const nl = chunk.indexOf("\n");
				const headerLine = chunk.slice(0, nl === -1 ? chunk.length : nl);
				// Must be this URL's response AND a raw fetch — the raw marker is always
				// the last token of the header, so bounded summary/line fetches are safe.
				if (!headerLine.includes(`web_fetch ${url}`) || !headerLine.includes("(raw)")) continue;
				if (chunk.includes("[content omitted —")) continue; // already collapsed (idempotent)
				chunks[ci] = headerLine + "\n\n" + webFetchMarker;
				changed = true;
			}
		}
		if (changed) {
			chatHistory[mi + 1] = { ...resp, content: chunks.join("\n\n---\n\n") };
			reEstimate(mi + 1);
		}
	};

	for (let i = 0; i < chatHistory.length; i++) {
		if (!isOld(i)) continue;
		const tcs = chatHistory[i].toolCalls || [];
		if (tcs.length) {
			let changed = false;
			// Build a FRESH toolCalls array with per-call copies for the calls we collapse.
			// This is load-bearing: messages are shallow-copied upstream (one spread per message),
			// so nested toolCalls/functionCall are STILL shared references with the persisted
			// session.messages. Mutating co.args in place would corrupt the persisted history;
			// replacing the top-level message object (below) keeps the local copy clean, matching
			// the read-file dedup + web_fetch precedent.
			const newTcs = tcs.map(tc => {
				const co = tc.functionCall || tc;
				const name = co.name || tc.name;
				const args = co.args || co.arguments;
				if (isCollapsedArgs(args)) return tc; // idempotent: already collapsed
				let newArgs = null;
				if (name === "create_file") newArgs = collapseCreateArgs(args);
				else if (name === "edit_file") newArgs = collapseEditArgs(args);
				else return tc; // never truncate other tool call args
				changed = true;
				if (tc.functionCall) {
					return { ...tc, functionCall: { ...tc.functionCall, args: newArgs, arguments: newArgs } };
				}
				return { ...tc, args: newArgs, arguments: newArgs };
			});
			if (changed) {
				chatHistory[i] = { ...chatHistory[i], toolCalls: newTcs };
				reEstimate(i);
			}
		}
		collapseWebFetchRawResponses(chatHistory[i]);
	}

	return chatHistory;
}
