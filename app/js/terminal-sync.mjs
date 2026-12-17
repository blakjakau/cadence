// terminal-sync.mjs
// Cross-window coordination for terminal sessions using BroadcastChannel.
//
// Two kinds of windows participate:
//   - The Cadence MAIN window (no ?terminal=1 param).
//   - A STANDALONE terminal window (?terminal=1), which is a full-bleed
//     terminal-only shell that can host one or more PTY sessions.
//
// Messages carried on the channel:
//   presence : join / leave / ping / pong   (so main knows a standalone is open)
//   open_in_window  {dir, prompt}           -> standalone creates a new terminal there
//   attach_request  {key, to?}              -> target window adopts a PTY by key.
//                                              No `to` => the MAIN window adopts it.
//                                              `to` set => that standalone adopts it.
//
// The channel is a fire-and-forget presence + command bus. The PTY itself is
// owned by the backend registry; these messages only coordinate which window
// opens a view onto it.
class TerminalSync {
	constructor() {
		this.instanceId = crypto.randomUUID();
		this.isStandalone = new URLSearchParams(location.search).get("terminal") === "1";
		// instanceId -> {title, seen} for live standalone windows. `seen` is a
		// last-seen timestamp (ms); `title` is the window's display name used to
		// disambiguate targets in the window-aware context menu.
		this.standaloneWindows = new Map();
		this._pingInFlight = false;
		this.channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("cadence_terminal_windows") : null;
		if (this.channel) {
			this.channel.onmessage = (e) => this._handle(e.data);
		}
		// A standalone window gets a stable, human-readable title ("Cadence
		// Terminal N") from a localStorage counter so multiple windows are
		// distinguishable in the tab bar and the context menu.
		if (this.isStandalone) {
			this.windowTitle = this._nextWindowTitle();
			document.title = this.windowTitle;
		} else {
			this.windowTitle = "Main";
		}
		// Announce ourselves. A standalone window's presence is what makes the
		// main window route "Open Terminal Here" to it.
		if (this.isStandalone) this._broadcast("join", { title: this.windowTitle });
		// Periodic heartbeat so the main window's presence map stays fresh
		// (entries expire after 10s; we ping every 5s). The main window's
		// `ping` handler already calls _noteStandalone, so this keeps the
		// window-aware context menu populated.
		if (this.isStandalone) {
			setInterval(() => this._broadcast("ping", { title: this.windowTitle }), 5000);
		}
		window.addEventListener("beforeunload", () => this._broadcast("leave"));
	}

	// Picks the next "Cadence Terminal N" number from a persistent localStorage
	// counter. A counter (vs. a presence scan) is race-free at boot: a fresh
	// window hasn't yet seen other windows' `join` messages, so it can't
	// reliably compute a free number from the presence map. The number grows
	// monotonically across sessions, which is acceptable — "Cadence Terminal 3"
	// is fine even after earlier windows closed. The same string is used for
	// both the browser tab title and the presence title, so the context menu
	// and the tab bar agree.
	_nextWindowTitle() {
		const KEY = "cadence_terminal_window_counter";
		let n = 1;
		try {
			n = (parseInt(localStorage.getItem(KEY), 10) || 0) + 1;
			localStorage.setItem(KEY, String(n));
		} catch (err) {
			// localStorage unavailable (private mode) — fall back to a timestamp.
			n = Date.now() % 100000;
		}
		return `Cadence Terminal ${n}`;
	}

	_broadcast(action, data = {}) {
		if (!this.channel) return;
		try {
			this.channel.postMessage({ action, senderId: this.instanceId, ...data, timestamp: Date.now() });
		} catch (err) {
			console.warn("[TerminalSync] Failed to post broadcast message:", err);
		}
	}

	// Records a live standalone window in the presence map. Standalone windows
	// announce their `title` so the main window can disambiguate targets.
	_noteStandalone(senderId, title) {
		const prev = this.standaloneWindows.get(senderId);
		this.standaloneWindows.set(senderId, {
			title: title || prev?.title || "Cadence Terminal",
			seen: Date.now(),
		});
	}

	_handle(msg) {
		if (!msg || !msg.action || msg.senderId === this.instanceId) return;
		switch (msg.action) {
			case "join":
				this._noteStandalone(msg.senderId, msg.title);
				break;
			case "leave":
				this.standaloneWindows.delete(msg.senderId);
				break;
			case "ping":
				this._noteStandalone(msg.senderId, msg.title);
				// Answer only if we are a standalone window (the ping target).
				if (this.isStandalone) this._broadcast("pong", { to: msg.senderId, title: this.windowTitle });
				break;
			case "pong":
				this._noteStandalone(msg.senderId, msg.title);
				break;
			case "open_in_window":
				// A standalone window creates a fresh terminal in the requested dir.
				if (this.isStandalone && window.terminalManager) {
					if (msg.dir) window.terminalManager._pendingDir = msg.dir;
					window.terminalManager.createNewTerminalSession();
				}
				break;
			case "attach_request":
				// Adopt a session (by PTY key). Routed by `to`:
				//   - no `to`   -> the MAIN window adopts it.
				//   - `to` set  -> that specific standalone window adopts it.
				if (!window.terminalManager || !msg.key) break;
				if (msg.to) {
					if (this.isStandalone && msg.to === this.instanceId) {
						window.terminalManager.bootAttach(msg.key);
					}
				} else if (!this.isStandalone) {
					window.terminalManager.bootAttach(msg.key);
				}
				break;
		}
	}

	// True if a standalone window has been seen within the last 10s.
	hasStandalone() {
		const now = Date.now();
		for (const [id, win] of this.standaloneWindows) {
			if (now - win.seen < 10000) return true;
			this.standaloneWindows.delete(id);
		}
		return false;
	}

	// Ordered list of live standalone windows as {id, title}, for the
	// window-aware context menu. Prunes stale entries (>10s) as a side effect.
	windowTitles() {
		const now = Date.now();
		const out = [];
		for (const [id, win] of this.standaloneWindows) {
			if (now - win.seen < 10000) {
				out.push({ id, title: win.title });
			} else {
				this.standaloneWindows.delete(id);
			}
		}
		return out;
	}

	// Ask a live standalone window to open a new terminal in `dir`.
	// Returns a Promise<boolean>: true if a standalone answered and we routed
	// the request to it; false if none answered (caller falls back to the panel).
	async openInStandaloneWindow(dir, prompt) {
		if (!this.channel || this._pingInFlight) return false;
		this._pingInFlight = true;
		try {
			let answered = false;
			const onAnswer = (e) => {
				const m = e.data;
				if (m?.action === "pong" && m.senderId !== this.instanceId) {
					answered = true;
					this._noteStandalone(m.senderId, m.title);
				}
			};
			this.channel.addEventListener("message", onAnswer);
			this._broadcast("ping");
			// Give a standalone a short window to answer.
			await new Promise((r) => setTimeout(r, 250));
			this.channel.removeEventListener("message", onAnswer);
			if (!answered) return false;
			this._broadcast("open_in_window", { dir, prompt });
			return true;
		} finally {
			this._pingInFlight = false;
		}
	}

	// Ask the MAIN window to adopt the session with PTY `key`.
	attachToMain(key) {
		if (!key) return;
		this._broadcast("attach_request", { key });
	}

	// Ask a SPECIFIC standalone window (by instance id) to adopt the session
	// with PTY `key`. The target window's `attach_request` handler ignores the
	// message unless `to` matches its own id.
	attachToWindow(targetId, key) {
		if (!key || !targetId) return;
		this._broadcast("attach_request", { key, to: targetId });
	}
}

// Singleton shared across the app (one per window).
export const terminalSync = new TerminalSync();
export default terminalSync;
