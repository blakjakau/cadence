// <remote-session-settings> — fly-out aside exposing per-session flags.
//
// Usage:
//   const panel = document.createElement("remote-session-settings");
//   panel.session = session;          // object with the flags below
//   panel.connections = [{id, name}]; // options for the connection select
//   panel.addEventListener("change", (e) => {
//       // e.detail = { flags } — the full set of flags to persist
//   });
//   document.body.append(panel);
//   panel.show();   // slide in
//   panel.hide();   // slide out
//
// Flags (mirrors ai-manager session config):
//   agentMode, planningMode, forgivenessMode, openEditsForReview,
//   allowRunCommand, sandboxCommands, allowSubAgents,
//   thinkingLevel, connectionId, pinnedRoots[]

import { Button } from "./button.mjs";

const THINKING_LEVELS = [
	{ value: "auto", label: "Think: Auto" },
	{ value: "off", label: "Think: Off" },
	{ value: "low", label: "Think: Low" },
	{ value: "medium", label: "Think: Med" },
	{ value: "high", label: "Think: High" },
	{ value: "unlimited", label: "Think: Max" }
];

const TOGGLES = [
	{ key: "agentMode", label: "Agent Mode", desc: "Agentic tool loop" },
	{ key: "planningMode", label: "Planning Mode", desc: "Plan before acting" },
	{ key: "forgivenessMode", label: "Forgiveness Mode", desc: "Skip permission prompts" },
	{ key: "openEditsForReview", label: "Open Edits for Review", desc: "Open files in tabs" },
	{ key: "allowRunCommand", label: "Allow Run Command", desc: "Enable command tool" },
	{ key: "sandboxCommands", label: "Sandbox Commands", desc: "Run commands in sandbox" },
	{ key: "allowSubAgents", label: "Allow Sub Agents", desc: "Spawn sub-agents" },
];

class RemoteSessionSettings extends HTMLElement {
	constructor() {
		super();
		this._session = {};
		this._connections = [];
		this._open = false;
		this._allowedOrigins = [];
	}

	get session() { return this._session; }
	set session(s) {
		this._session = s || {};
		this._syncFromSession();
	}

	get connections() { return this._connections; }
	set connections(c) {
		this._connections = c || [];
		this._renderConnections();
	}

	get allowedOrigins() { return this._allowedOrigins; }
	set allowedOrigins(o) {
		this._allowedOrigins = o || [];
		this._renderOrigins();
	}

	// --- Lifecycle ---
	connectedCallback() {
		if (!this._built) { this._build(); this._built = true; }
		this._syncFromSession();
	}

	show() { this._open = true; this.classList.add("open"); }
	hide() { this._open = false; this.classList.remove("open"); }

	// --- Build static structure ---
	_build() {
		this.classList.add("remote-settings");

		const header = document.createElement("div");
		header.className = "rs-header";
		const title = document.createElement("span");
		title.className = "rs-title";
		title.textContent = "Session Settings";
		const close = new Button("close");
		close.className = "rs-close";
		close.setIcon("close");
		close.addEventListener("click", () => this.hide());
		header.append(title, close);
		this.append(header);

		const body = document.createElement("div");
		body.className = "rs-body";

		// Boolean toggles
		const toggleGroup = document.createElement("div");
		toggleGroup.className = "rs-group";
		for (const t of TOGGLES) {
			toggleGroup.append(this._makeToggle(t));
		}
		body.append(toggleGroup);

		// Thinking level
		body.append(this._makeSelect("thinkingLevel", "Thinking Level", THINKING_LEVELS, "rs-thinking"));

		// Connection
		const connGroup = document.createElement("div");
		connGroup.className = "rs-group";
		const connLabel = document.createElement("div");
		connLabel.className = "rs-select-label";
		connLabel.textContent = "Connection";
		connGroup.append(connLabel);
		this._connSelect = document.createElement("select");
		this._connSelect.className = "rs-select rs-connection";
		this._connSelect.addEventListener("change", () => this._emit());
		connGroup.append(this._connSelect);
		body.append(connGroup);

		// Pinned roots (read-only list)
		const rootsGroup = document.createElement("div");
		rootsGroup.className = "rs-group";
		const rootsLabel = document.createElement("div");
		rootsLabel.className = "rs-select-label";
		rootsLabel.textContent = "Pinned Roots";
		this._rootsList = document.createElement("ul");
		this._rootsList.className = "rs-roots";
		rootsGroup.append(rootsLabel, this._rootsList);
		body.append(rootsGroup);

		// Allowed origins (read-only, set by workspace owner)
		const originsGroup = document.createElement("div");
		originsGroup.className = "rs-group";
		const originsLabel = document.createElement("div");
		originsLabel.className = "rs-select-label";
		originsLabel.textContent = "Allowed Origins";
		this._originsList = document.createElement("ul");
		this._originsList.className = "rs-origins";
		originsGroup.append(originsLabel, this._originsList);
		body.append(originsGroup);

		this.append(body);
	}

	_makeToggle({ key, label, desc }) {
		const row = document.createElement("label");
		row.className = "rs-toggle-row";
		const text = document.createElement("div");
		text.className = "rs-toggle-text";
		const name = document.createElement("span");
		name.className = "rs-toggle-name";
		name.textContent = label;
		const d = document.createElement("span");
		d.className = "rs-toggle-desc";
		d.textContent = desc;
		text.append(name, d);

		const input = document.createElement("input");
		input.type = "checkbox";
		input.className = "rs-toggle-input";
		input.dataset.key = key;
		input.addEventListener("change", () => this._emit());

		row.append(text, input);
		return row;
	}

	_makeSelect(key, label, options, cls) {
		const group = document.createElement("div");
		group.className = "rs-group";
		const lbl = document.createElement("div");
		lbl.className = "rs-select-label";
		lbl.textContent = label;
		const sel = document.createElement("select");
		sel.className = `rs-select ${cls}`;
		sel.dataset.key = key;
		for (const opt of options) {
			const o = document.createElement("option");
			const val = typeof opt === "object" ? opt.value : opt;
			const label = typeof opt === "object" ? opt.label : opt;
			o.value = val;
			o.textContent = label;
			sel.append(o);
		}
		sel.addEventListener("change", () => this._emit());
		group.append(lbl, sel);
		return group;
	}

	// --- Sync DOM from session ---
	_syncFromSession() {
		const s = this._session || {};
		for (const row of this.querySelectorAll(".rs-toggle-input")) {
			const key = row.dataset.key;
			row.checked = s[key] !== false; // default true when unset
		}
		const thinking = this.querySelector(".rs-thinking");
		if (thinking) {
			const val = s.thinkingLevel || "auto";
			if (![...thinking.options].some(o => o.value === val)) {
				const o = document.createElement("option");
				o.value = val; o.textContent = val;
				thinking.append(o);
			}
			thinking.value = val;
		}
		this._renderConnections();
		this._renderRoots();
	}

	_renderConnections() {
		const s = this._session || {};
		const current = s.connectionId || "";
		const sel = this._connSelect;
		sel.innerHTML = "";
		const empty = document.createElement("option");
		empty.value = "";
		empty.textContent = "Default";
		sel.append(empty);
		for (const c of this._connections) {
			const o = document.createElement("option");
			o.value = c.id;
			o.textContent = c.name || c.id;
			sel.append(o);
		}
		sel.value = current;
	}

	_renderRoots() {
		const roots = this._session?.pinnedRoots || [];
		this._rootsList.innerHTML = "";
		if (roots.length === 0) {
			const li = document.createElement("li");
			li.className = "rs-root-empty";
			li.textContent = "None pinned";
			this._rootsList.append(li);
			return;
		}
		for (const r of roots) {
			const li = document.createElement("li");
			li.className = "rs-root-item";
			li.textContent = r;
			this._rootsList.append(li);
		}
	}

	_renderOrigins() {
		if (!this._originsList) return;
		const origins = this._allowedOrigins || [];
		this._originsList.innerHTML = "";
		if (origins.length === 0) {
			const li = document.createElement("li");
			li.className = "rs-root-empty";
			li.textContent = "None configured";
			this._originsList.append(li);
			return;
		}
		for (const o of origins) {
			const li = document.createElement("li");
			li.className = "rs-root-item";
			li.textContent = o;
			this._originsList.append(li);
		}
	}

	// --- Emit ---
	_emit() {
		const flags = {};
		for (const row of this.querySelectorAll(".rs-toggle-input")) {
			flags[row.dataset.key] = row.checked;
		}
		const thinking = this.querySelector(".rs-thinking");
		if (thinking) flags.thinkingLevel = thinking.value;
		flags.connectionId = this._connSelect.value;
		flags.pinnedRoots = [...(this._session?.pinnedRoots || [])];

		// Reflect back onto the in-memory session object.
		Object.assign(this._session, flags);

		this.dispatchEvent(new CustomEvent("change", { detail: { flags }, bubbles: true }));
	}
}

customElements.define("remote-session-settings", RemoteSessionSettings);
export { RemoteSessionSettings };
