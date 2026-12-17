
import { Button, Icon, Block, Inline } from "./elements.mjs";
import { loadScript, addStylesheet } from "./elements/utils.mjs";
import conduitClient from "./conduit-client.mjs";
import { TabBar } from "./elements/tabbar.mjs";
import { SettingsPanel } from "./elements/settings-panel.mjs";
import { TabItem } from "./elements/tabitem.mjs";
import { Modal } from './elements/modal.mjs'; // Import Modal
import terminalSync from './terminal-sync.mjs';

// The URL for the backend WebSocket server
const CONDUIT_RELEASE_TAG = "v0.0.11";
const CONDUIT_DOWNLOAD_PATH = `https://github.com/blakjakau/dev.jakbox.conduit/releases/download/${CONDUIT_RELEASE_TAG}`;
const CONDUIT_PROTOCOL_URL = 'conduit://';

class TerminalManager {
	constructor() {
		this._initialized = false;
		this.port = window.location.port || 3022;
		this.settingsPanel = null;
		this.settingsButton = null;
		this.conduitStatus = { isRunning: false, isInstalled: false, version: 'N/A', mode: 'unknown' };
		this.config = {
			prompt: "$ ",
			backgroundColor: "#1e1e1e",
			fontSize: 13,
			defaultDir: "home" // "home", "current", "restore"
		};
		this.isPolling = false;
		this.keepAliveIntervalId = null;
		this._fitDebounce = null

		this._sessions = new Map(); // Map: sessionId -> { term, fitAddon, ws, containerElement, tabItem }
		this._activeSessionId = null;
		this._nextSessionId = 1; // Simple counter for session IDs

		this.panel = null; // Reference to the SidebarPanel that hosts this manager's UI
	}

	setPort(port) {
		this.port = parseInt(port) || this.port;
	}

	get wsHost() {
		return window.location.host || `localhost:${this.port}`;
	}

	get baseUrl() {
		return window.location.origin || `http://localhost:${this.port}`;
	}

	get wsUrl() {
		const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		return `${wsProtocol}//${this.wsHost}/terminal`;
	}

	get conduitUpUrl() {
		return `${this.baseUrl}/up`;
	}

	get conduitInstallUrl() {
		return `${this.baseUrl}/install-user`;
	}

	get conduitUninstallUrl() {
		return `${this.baseUrl}/uninstall`;
	}

	get conduitKillUrl() {
		return `${this.baseUrl}/kill`;
	}

    /**
     * Initializes the TerminalManager and creates its UI within the provided panel.
     * This method is called once when the UI is created.
     * @param {HTMLElement} panel - The SidebarPanel instance that will host the terminal UI.
     */
	async init(panel) {
		this._loadSettings();
		this._updateKeepAlive();

		this.panel = panel;
		this.panel.classList.add('terminal-panel-container'); // Add a class for specific styling if needed

		// Create TabBar for managing terminal sessions
		this.sessionTabBar = new TabBar();
		this.sessionTabBar.setAttribute("slim", "");
		this.sessionTabBar.classList.add("terminal-session-tabs");
		this.sessionTabBar.classList.add("tabs-inverted");
		this.sessionTabBar.exclusiveDropType = "terminal-tab";
		this.sessionTabBar.click = (e) => this.switchTerminalSession(e.tab.config.id);
		this.sessionTabBar.close = (e) => this.deleteTerminalSession(e.tab.config.id, e.tab, { sendClose: true });
		this.sessionTabBar.context = (e) => this._showTerminalTabContextMenu(e);

		// Button to create a new terminal session — left/right click shows a
		// dynamic context menu listing all live PTY sessions (attachable) plus
		// a "New Terminal" item.
		const newTerminalButton = new Button(""); // No text
		newTerminalButton.icon = "add_circle";
		newTerminalButton.classList.add("new-terminal-button");
		newTerminalButton.onclick = (e) => this._showNewTerminalContextMenu(e);
		newTerminalButton.oncontextmenu = (e) => { e.preventDefault(); this._showNewTerminalContextMenu(e); };
		newTerminalButton.showClose = false; // Hide close button for 'New Terminal' button

		this.settingsButton = new Button("");
		this.settingsButton.icon = "settings";
		this.settingsButton.classList.add("settings-button");
		this.settingsButton.onclick = () => this.toggleSettingsPanel();

		// Sandbox mode selector for the active terminal tab (unsandboxed /
		// sandboxed / attach to an agent session's shared sandbox). Rendered
		// as panel chrome at the top-right of the terminal panel (just left of
		// the drawer minimize toggle), not in the tab bar.
		this.sandboxButton = new Button("");
		this.sandboxButton.icon = "shield";
		this.sandboxButton.classList.add("sandbox-button");
		this.sandboxButton.onclick = () => {
			// The custom Button element doesn't natively swallow clicks when
			// disabled, so guard here: no active tab means nothing to configure.
			if (this.sandboxButton.hasAttribute("disabled")) return;
			this._showSandboxModeDialog();
		};

		// The 'New Terminal' and settings controls live in the tab bar.
		this.sessionTabBar.append(newTerminalButton, this.settingsButton);

		// Wrapper for individual terminal instance containers
		this.terminalContainersWrapper = document.createElement("div");
		this.terminalContainersWrapper.classList.add("terminal-containers-wrapper");
		
		// NEW: Create elements for loading and empty states
		this._loadingStateElement = this._createLoadingStateElement();
		this._emptyStateElement = this._createEmptyStateElement();
		this.terminalContainersWrapper.append(this._loadingStateElement, this._emptyStateElement);

		// Append UI elements. The containing panel should use flexbox to manage layout.
		// The sandbox button is absolutely positioned (see .sandbox-button in
		// main.css) so its DOM order among the panel's children is irrelevant.
		this.panel.append(this.sandboxButton, this.terminalContainersWrapper, this.sessionTabBar);

		// ResizeObserver to fit the *active* terminal when its container (this panel) resizes
		const resizeObserver = new ResizeObserver(() => this.fit());
		resizeObserver.observe(this.panel);
	}

	/**
	 * Loads xterm.js scripts/styles (only once) and creates a new xterm.js instance.
	 * @param {HTMLElement} containerElement - The DOM element to open the terminal in.
	 * @returns {Promise<{term: Terminal, fitAddon: FitAddon}|null>} Object with xterm instance and fit addon, or null if loading fails.
	 */
	/**
	 * Loads xterm.js and its addons from CDN, verifying the required globals
	 * actually exist on `window` rather than trusting `_initialized`. A script
	 * tag can exist while its global was never set (e.g. a prior load raced, or
	 * `loadScript` early-returned on a cached tag), so we (re)load any missing
	 * global on demand. This makes 2nd+ terminal creation resilient instead of
	 * throwing on an undefined `window.WebLinksAddon`.
	 * @returns {Promise<boolean>} true if all globals are available, false otherwise.
	 */
	async _ensureScripts() {
		// Load a script, forcing a real re-fetch if a stale <script> tag is
		// already in the DOM. `loadScript` early-returns when the tag exists, so
		// a previously-failed load (tag present, global never set) would never
		// recover. Removing the tag first guarantees a fresh network fetch.
		const loadIfMissing = async (src, globalName, attempts = 3) => {
			for (let i = 0; i < attempts; i++) {
				if (window[globalName]) return true;
				const existing = document.querySelector(`script[src="${src}"]`);
				if (existing) existing.remove();
				try {
					await loadScript(src);
				} catch (e) {
					console.warn(`xterm script load attempt ${i + 1}/${attempts} failed for ${src}`, e);
				}
				if (window[globalName]) return true;
			}
			return !!window[globalName];
		};

		try {
			if (!window.Terminal) {
				await addStylesheet("https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css");
				await loadIfMissing("https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.min.js", "Terminal");
			}
			if (!window.FitAddon) {
				await loadIfMissing("https://cdn.jsdelivr.net/npm/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.min.js", "FitAddon");
			}
			if (!window.WebLinksAddon) {
				await loadIfMissing("https://cdn.jsdelivr.net/npm/xterm-addon-web-links@0.8.0/lib/xterm-addon-web-links.min.js", "WebLinksAddon");
			}
			this._initialized = true; // Mark scripts loaded
		} catch (error) {
			this.panel.textContent = "Error loading terminal scripts."; // Display error on the panel
			console.error(error);
			return false;
		}

		// Safety net: if a global is still missing after (re)loading, report it.
		if (!window.Terminal || !window.FitAddon || !window.WebLinksAddon) {
			console.error("xterm.js globals missing after load attempt:", {
				Terminal: !!window.Terminal,
				FitAddon: !!window.FitAddon,
				WebLinksAddon: !!window.WebLinksAddon,
			});
			return false;
		}
		return true;
	}

	async _createTerminalInstance(containerElement) {
		// Ensure xterm.js and addons are loaded and their globals are present.
		if (!await this._ensureScripts()) {
			return null; // Abort if scripts failed to load
		}

		// Create a new xterm.js instance
		const term = new window.Terminal({
			cursorBlink: true,
			fontFamily: "monospace",
			fontSize: this.config.fontSize || 13,
			cursorStyle: 'bar', // Set cursor style to thin bar
			theme: {
				background: this.config.backgroundColor || '#1e1e1e',
				foreground: '#d4d4d4',
				selectionBackground: '#5c5c5c',
			},
		});

		// Load the fit addon for this specific terminal instance
		const fitAddon = new window.FitAddon.FitAddon();
		term.loadAddon(fitAddon);

		// Load the weblinks addon for this specific terminal instance
		const webLinksAddon = new window.WebLinksAddon.WebLinksAddon();
		term.loadAddon(webLinksAddon);
		// Open the terminal in the provided container
		term.open(containerElement);

		// // Handle CTRL+1 through CTRL+9 tab switching
		// term.attachCustomKeyEventHandler((event) => {
		// 	if (event.type === "keydown") {
		// 		const isCtrl = event.ctrlKey || event.metaKey;
		// 		if (isCtrl && event.key >= "1" && event.key <= "9") {
		// 			const index = parseInt(event.key) - 1;
		// 			const tab = this.sessionTabBar.tabs[index];
		// 			if (tab) {
		// 				event.preventDefault();
		// 				event.stopPropagation();
		// 				tab.click();
		// 			}
		// 			return false;
		// 		}
		// 	}
		// 	return true;
		// });

		return { term, fitAddon };
	}

	/**
	 * Establishes a WebSocket connection for a given xterm.js instance and sets up event listeners.
	 * @param {string} sessionId - The ID of the session this WebSocket belongs to.
	 * @param {Terminal} term - The xterm.js instance to connect.
	 * @returns {WebSocket} The established WebSocket instance.
	 */
	_connectWebSocket(sessionId, term) {
		let url = this.wsUrl + `?sessionId=${sessionId}`;
		if (this.config.prompt) url += `&prompt=${encodeURIComponent(this.config.prompt)}`;
		
		// Attach to an existing PTY session (reload-recover / split-to-window).
		// When a sessionKey is present, the backend joins the shared PTY instead
		// of spawning a fresh one, and sends the scrollback tail on connect.
		const sess0 = this._sessions.get(sessionId);
		if (sess0?.sessionKey) {
			url += `&attach=${encodeURIComponent(sess0.sessionKey)}`;
		}
		
		let dir = "";
		
		// 0. Explicit directory requested by an external caller (e.g. "Open Terminal Here" from an AI session tab)
		if (this._pendingDir) {
			dir = this._pendingDir;
			this._pendingDir = null; // Consume the override so it only applies to this connection
		}

		const activeEl = document.activeElement;
		const isTerminalFocused = activeEl && (activeEl.closest?.(".terminal-instance-container") || activeEl.closest?.(".terminal-panel-container"));

		// 1. If terminal currently has focus (e.g. CTRL+N from terminal), prioritize current terminal's CWD.
		// Only when no explicit directory was requested (step 0), so an "Open Terminal Here"
		// override is not clobbered by the currently-focused terminal's CWD.
		if (!dir && isTerminalFocused && this._activeSessionId) {
			const activeSession = this._sessions.get(this._activeSessionId);
			if (activeSession && activeSession.cwd) {
				dir = activeSession.cwd;
			}
		}

		// 2. Directory of the currently active/focused code editor tab
		if (!dir) {
			const activeTab = window.ui?.currentTabs?.activeTab || window.ui?.leftTabs?.activeTab || window.ui?.rightTabs?.activeTab;
			if (activeTab?.config) {
				const config = activeTab.config;
				const filePath = config.handle?.path || config.fileItem?.path || config.path || (typeof config.folder === 'string' ? config.folder : null);
				if (filePath && typeof filePath === 'string') {
					const normalized = filePath.replace(/\\/g, '/');
					if (config.isDir || config.handle?.isDir) {
						dir = normalized;
					} else {
						const parts = normalized.split('/');
						parts.pop();
						dir = parts.join('/');
					}
				}
			}
		}

		// 3. Fallback: CWD of the current active terminal window
		if (!dir && this._activeSessionId) {
			const activeSession = this._sessions.get(this._activeSessionId);
			if (activeSession && activeSession.cwd) {
				dir = activeSession.cwd;
			}
		}

		// 4. Root of the currently active AI session (primary root, else first pinned root)
		if (!dir) {
			const activeAISession = window.ui?.aiManager?.activeSession;
			const primaryRoot = activeAISession?.primaryRoot;
			const pinnedRoots = activeAISession?.pinnedRoots || [];
			if (primaryRoot && typeof primaryRoot === 'string' && pinnedRoots.includes(primaryRoot)) {
				dir = primaryRoot;
			} else {
				const aiRoot = pinnedRoots[0];
				if (aiRoot && typeof aiRoot === 'string') {
					dir = aiRoot;
				}
			}
		}

		// 5. Fallback: First root folder of the current project workspace
		if (!dir) {
			const rawFolder = window.workspace?.folders?.[0];
			dir = typeof rawFolder === 'string' ? rawFolder : (rawFolder?.path || rawFolder?.name || "");
		}

		if (dir) url += `&dir=${encodeURIComponent(dir)}`;

		// Sandbox mode for this tab (see _showSandboxModeDialog). Default is
		// unsandboxed (today's behavior); the user can opt into a shared
		// namespace or attach to an agent session's sandbox.
		const sess = this._sessions.get(sessionId);
		const sandboxMode = sess?.sandboxMode || "unsandboxed";
		if (sandboxMode === "sandboxed") {
			url += `&sandbox=1&tab=${encodeURIComponent(sessionId)}`;
			const folders = (window.workspace?.folders || [])
				.map(f => typeof f === 'string' ? f : (f?.path || f?.name || ""))
				.filter(Boolean);
			if (folders.length > 0) {
				url += `&sandbox_roots=${encodeURIComponent(folders.join(","))}`;
			}
			// Networked vs air-gapped profile (cadence_sbx_net vs cadence_sbx_shell).
			if (sess?.sandboxNet) {
				url += `&sandbox_net=1`;
			}
		} else if (sandboxMode === "attach" && sess?.sandboxAttachSession) {
			url += `&sandbox=attach&session=${encodeURIComponent(sess.sandboxAttachSession)}&tab=${encodeURIComponent(sessionId)}`;
		}

		const ws = new WebSocket(url);
		ws.binaryType = 'arraybuffer';
		ws.onopen = () => {
			// Attaching to an existing PTY (split-to-window / reload-recover): the
			// backend sends the scrollback tail as the first binary frame. Do NOT
			// reset/clear, or we'd wipe that history before it renders.
			const attaching = Boolean(sess?.sessionKey);
			if (!attaching) {
				// A new pty session means a fresh screen. term.clear() only wipes
				// the visible viewport, so also reset() to clear the scrollback
				// buffer (and terminal state) left over from the previous session.
				term.reset();
				term.clear();
				term.writeln(`Connected to terminal session: ${sessionId}\r\n`);
			}
			this.fit(); // Fit immediately after connection is established
		};
		ws.onmessage = (event) => {
			if (typeof event.data === 'string') {
				// Handle TextMessage (JSON control messages)
				try {
					const msg = JSON.parse(event.data);
				if (msg.type === "terminalInfo") {
						const session = this._sessions.get(sessionId);
						if (session) {
							session.hostname = msg.hostname;
							session.cwd = msg.cwd;
							// Persistent PTY session key (survives window reload / split).
							session.sessionKey = msg.sessionKey || session.sessionKey;
							// Sandbox metadata (shared instance id, co-owners, status)
							session.sandboxId = msg.sandboxID || "";
							session.sandboxOwners = Array.isArray(msg.sandboxOwners) ? msg.sandboxOwners : [];
							session.sandboxStatus = msg.sandbox || "";
						session.sandboxShared = msg.sandboxShared === true;
						// Shell profile (air-gapped vs networked) drives the net chip.
session.sandboxProfile = msg.sandboxProfile || "";
						// User-assigned name persisted on the PTY session (re-attach / split).
						if (msg.name && msg.name.trim()) {
							session.name = msg.name;
							session.tabItem.name = msg.name;
						}
						this._updateSandboxBadge(sessionId);
						this._updateTerminalTabName(sessionId);
						}
						return; // Handled
				}
				} catch (e) {
					// Not JSON, write as raw text
				}
				term.write(event.data);
			} else {
				// Handle BinaryMessage (ArrayBuffer) from PTY
				const arrayBuffer = event.data;
				const uint8Array = new Uint8Array(arrayBuffer);
				
				// Quick check for CWD update escape sequence: OSC 9;9;path ST
				// We decode to text to safely run the regex and strip it if present.
				const textDecoder = new TextDecoder('utf-8', { fatal: false });
				let text = textDecoder.decode(uint8Array);
				const CWD_UPDATE_REGEX = /\x1b]9;9;([^\x1b]*)\x1b\\/g;
				let hasMatch = false;
				let match;
				
				while ((match = CWD_UPDATE_REGEX.exec(text)) !== null) {
					hasMatch = true;
					// Format: "hostname|path" or just "path" (backward compat).
					// The shell emits: printf "\033]9;9;%s|%s\033\\" "$(hostname)" "$PWD"
					const raw = match[1];
					const pipeIdx = raw.indexOf('|');
					const newHostname = pipeIdx > 0 ? raw.slice(0, pipeIdx) : null;
					const newCwd = pipeIdx > 0 ? raw.slice(pipeIdx + 1) : raw;
					const session = this._sessions.get(sessionId);
					if (session) {
						session.cwd = newCwd;
						if (newHostname) session.hostname = newHostname;
						localStorage.setItem('terminalLastDir', newCwd);
						this._updateTerminalTabName(sessionId);
					}
					// Notify the backend so the PTY registry tracks the live cwd + hostname
					// (visible to other windows via /api/pty-sessions + terminalInfo).
					if (ws.readyState === WebSocket.OPEN) {
						ws.send(JSON.stringify({ type: "cwd", content: raw }));
					}
					text = text.replace(match[0], '');
				}

				if (hasMatch) {
					// We modified the output, so write the text
					term.write(text);
				} else {
					// Write raw binary for perfect passthrough (fixes vim encoding issues)
					term.write(uint8Array);
				}
			}
		};
		ws.onerror = (error) => {
			console.error(`WebSocket Error for session ${sessionId}:`, error);
			term.writeln(`\r\n\n[Connection Error for session ${sessionId}: Could not connect to terminal server or connection lost.]\r\n[Please ensure the Cadence backend server is running and accessible at ${this.wsUrl}]\r\n`);
			const session = this._sessions.get(sessionId);
			if (session && session.ws === ws) {
				this.deleteTerminalSession(sessionId, session.tabItem);
			}
		};

		ws.onclose = () => {
			const session = this._sessions.get(sessionId);
			if (session && session.ws === ws) {
				console.log(`WebSocket closed for session ${sessionId}.`);
				if(session.term) term.writeln("\r\n\n[Disconnected from terminal server.]\r\n");
				this.deleteTerminalSession(sessionId, session.tabItem);
			}
		};
		// Relay data typed into xterm.js to the WebSocket (to the PTY)
		term.onData((data) => {
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ type: "data", content: data }));
			}
		});
		// Handle terminal resize events and send new dimensions to the PTY
		term.onResize(({ cols, rows }) => {
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ type: "resize", cols, rows }));
			}
		});
		return ws;
	}

	/**
	 * Helper to clean up a specific session's associated resources (WebSocket, xterm.js instance).
	 * Does NOT remove DOM elements or tab items, as those are handled by deleteTerminalSession.
	 * @param {string} sessionId - The ID of the session to disconnect.
	 */
	_disconnectSession(sessionId, sendClose = false) {
		const session = this._sessions.get(sessionId);
		if (session) {
			if (session.ws) {
                // Remove handlers to prevent re-entrant calls when we manually close the socket.
                session.ws.onclose = null;
                session.ws.onerror = null;
                if (session.ws.readyState === WebSocket.OPEN) {
                    if (sendClose) {
                        // Explicit user-initiated tab close: tell the backend to
                        // kill the PTY if this is the last subscriber. If other
                        // windows/tabs are still attached, the PTY persists.
                        try { session.ws.send(JSON.stringify({ type: "close" })); } catch (_) {}
                    }
                    session.ws.close();
                }
			}
			if (session.term) {
				session.term.dispose(); // Dispose the xterm.js instance
			}
		}
	}

	/**
	 * Creates a new terminal session, including a new tab, xterm.js instance, and WebSocket connection.
	 */
	async createNewTerminalSession(options = {}) {
		// Ensure xterm.js scripts are loaded globally first (verifies the
		// globals actually exist, re-loading any that are missing).
		if (!await this._ensureScripts()) {
			console.error("Failed to load xterm.js scripts. Cannot create new terminal session.");
			return;
		}
		const sessionId = `term-${this._nextSessionId++}`;
		const sessionName = `Terminal ${this._nextSessionId - 1}`;
		// Create a dedicated container for this new terminal instance
		const terminalContainer = document.createElement("div");
		terminalContainer.classList.add("terminal-instance-container");
		terminalContainer.style.display = "none"; // Initially hidden
		this.terminalContainersWrapper.append(terminalContainer);
		// Create the xterm.js instance and its fit addon
		const { term, fitAddon } = await this._createTerminalInstance(terminalContainer);
		if (!term) {
			terminalContainer.remove(); // Clean up if terminal creation failed
			return;
		}
		// Create a new tab item for this session
			const tab = this.sessionTabBar.add({ name: sessionName, id: sessionId });
			tab.config.id = sessionId; // Ensure config has the session ID
			tab.on('dblclick', () => this.renameTerminalSession(sessionId));
		// Store all relevant data for this new session BEFORE connecting, so that
		// _connectWebSocket can pick up any preset sandbox mode. (Previously the
		// session was registered after the WebSocket connect, which meant the
		// connection always saw the default unsandboxed mode.)
		const sessionData = {
			term,
			fitAddon,
			containerElement: terminalContainer,
			tabItem: tab,
			// Parsed from `options`, used to pre-join an existing sandbox.
			sandboxMode: options.sandboxMode || "unsandboxed",
			sandboxAttachSession: options.sandboxAttachSession || null,
			// Stable PTY session key. Seeded from `options.attachKey` when booting
			// an attach (split-to-window / reload-recover); otherwise filled in
			// from the backend `terminalInfo` message once the PTY is created.
			sessionKey: options.attachKey || null,
		};
		this._sessions.set(sessionId, sessionData);
		// Update the empty-state panel now that we have a session (hides it and
		// refreshes the live PTY list when it is shown).
		this._updateEmptyState();
		// Establish WebSocket connection for this terminal (reads sandboxMode/
		// sandboxAttachSession from sessionData above)
		const ws = this._connectWebSocket(sessionId, term);
		sessionData.ws = ws;

		sessionData.tabItem.click(); // Activate the tab which triggers switchTerminalSession
		sessionData.term.focus(); // Focus the new terminal for immediate typing after tab activation
	}

	/**
	 * Creates a new terminal session that joins an existing PTY session by its
	 * stable key (split-to-window / reload-recover). The backend sends the
	 * scrollback ring on attach, so we do NOT reset/clear the terminal (see
	 * _connectWebSocket onopen).
	 * @param {string} key - The PTY session key to join.
	 */
	bootAttach(key) {
		if (!key) return;
		// Join an existing PTY session (split-to-window / reload-recover). The
		// backend sends the scrollback ring on attach, so we do NOT reset/clear
		// the terminal (see _connectWebSocket onopen).
		return this.createNewTerminalSession({ attachKey: key });
	}

	/**
	 * Opens the current terminal session in a new, standalone terminal window
	 * (?terminal=1&attach=<key>). The backend PTY registry fans the same PTY
	 * out to both windows, so the original tab keeps working too.
	 * @param {string} sessionId - The terminal session id to split out.
	 */
	openInNewWindow(sessionId) {
		const session = this._sessions.get(sessionId);
		const key = session?.sessionKey;
		if (!key) {
			window.modal?.toast?.("This terminal has no stable session key yet.");
			return;
		}
		const url = `${location.origin}${location.pathname}?terminal=1&attach=${encodeURIComponent(key)}`;
		window.open(url, "_blank", "noopener");
	}

	/**
	 * Context menu for the "New Terminal" (+) button. Dynamically populated with
	 * all live PTY sessions (status dot + name + path) plus a "New Terminal" item.
	 * Triggered on left or right click of the button.
	 * @param {Event} e - The click event from the button.
	 */
	async _showNewTerminalContextMenu(e) {
		const menu = document.getElementById("new_terminal_context");
		if (!menu) return;
		e.preventDefault();
		e.stopPropagation();

		const sessions = await this.listPtySessions();
		const localKeys = new Set([...this._sessions.values()].map(s => s.sessionKey).filter(Boolean));

		menu.innerHTML = "";

		for (const info of sessions) {
			const key = info.key;
			const attachedLocally = localKeys.has(key);
			const attachedElsewhere = !attachedLocally && (info.subscribers || 0) > 0;

			const item = document.createElement("ui-menu-item");
			item.setAttribute("command", `attach:${key}`);
			if (attachedLocally) item.setAttribute("disabled", "");

			const dot = document.createElement("span");
			dot.className = "pty-status-dot";
			if (attachedLocally) dot.classList.add("local");
			else if (attachedElsewhere) dot.classList.add("remote");
			else dot.classList.add("idle");

			const label = document.createElement("span");
			label.className = "pty-menu-label";
			const name = info.name || (key ? `${key.slice(0, 8)}...` : 'unknown');
			const path = info.cwd || '';
			label.textContent = path ? `${name}  ${path}` : name;

			item.append(dot, label);
			menu.appendChild(item);
		}

		const newItem = document.createElement("ui-menu-item");
		newItem.setAttribute("command", "new_terminal");
		newItem.setAttribute("icon", "add_circle");
		newItem.textContent = "New Terminal";
		menu.appendChild(newItem);

		menu.showAt(e);
	}

	/**
	 * Handles commands from the new-terminal context menu.
	 * @param {string} command - "new_terminal" or "attach:<key>".
	 */
	_handleNewTerminalCommand(command) {
		if (command === "new_terminal") {
			this.createNewTerminalSession();
		} else if (command.startsWith("attach:")) {
			const key = command.slice(7);
			this.createNewTerminalSession({ attachKey: key });
		}
	}

	/**
	 * Window-aware context menu for a terminal tab. Builds a fresh set of
	 * <ui-menu-item> children on the shared <ui-menu id="terminal_tab_context">
	 * (which lives empty in index.html) so the targets reflect the live set of
	 * windows:
	 *   - MAIN window      -> "Open in New Window" + one "Attach to <title>" per
	 *                         live standalone window.
	 *   - STANDALONE window-> "Attach to Main Window" + one "Attach to <title>"
	 *                         per *other* live standalone window.
	 * Every move action closes the local tab afterwards; the PTY itself survives
	 * in the backend registry (idle timer) and is re-adopted by the target window.
	 * @param {Event} e - The contextmenu event; `e.tab` is the ui-tab-item.
	 */
	_showTerminalTabContextMenu(e) {
		const menu = document.getElementById("terminal_tab_context");
		if (!menu) return;
		const sessionId = e.tab?.config?.id;
		const session = sessionId ? this._sessions.get(sessionId) : null;
		const key = session?.sessionKey || null;
		const standalone = terminalSync.isStandalone;

		// Build items dynamically. A session without a stable key yet can't be
		// moved, so don't open an empty menu in that case.
		menu.innerHTML = "";
		const items = [];
		items.push(this._ctxMenuItem("rename", "edit", "Rename"));
		if (key) {
			if (!standalone) {
				items.push(this._ctxMenuItem("open_in_new_window", "open_in_new", "Open in New Window"));
				for (const win of terminalSync.windowTitles()) {
					items.push(this._ctxMenuItem(`attach_to:${win.id}`, "attach_file", `Attach to ${win.title}`));
				}
			} else {
				items.push(this._ctxMenuItem("attach_to:main", "attach_file", "Attach to Main Window"));
				for (const win of terminalSync.windowTitles()) {
					if (win.id === terminalSync.instanceId) continue;
					items.push(this._ctxMenuItem(`attach_to:${win.id}`, "attach_file", `Attach to ${win.title}`));
				}
			}
		}
		if (items.length === 0) return;

		for (const el of items) menu.appendChild(el);
		this._activeSessionId = sessionId;
		this._activeSessionKey = key;
		menu.showAt(e);
	}

	// Creates a <ui-menu-item> for the window-aware context menu.
	_ctxMenuItem(command, icon, label) {
		const el = document.createElement("ui-menu-item");
		el.setAttribute("command", command);
		el.setAttribute("icon", icon);
		el.textContent = label;
		return el;
	}

	// Context-menu command: rename the active terminal tab.
	_ctxRename() {
		this.renameTerminalSession(this._activeSessionId);
	}

	/**
	 * Prompts the user for a new name and updates the tab label.
	 * @param {string} sessionId
	 */
	async renameTerminalSession(sessionId) {
		const session = this._sessions.get(sessionId);
		if (!session) return;
		const currentName = session.tabItem.name || `Terminal`;
		const newName = await window.modal.prompt("Enter new terminal name:", "Rename Terminal", currentName);
		if (newName && newName.trim() !== "") {
			session.tabItem.name = newName.trim();
			// Persist the name on the PTY session so re-attach / split-to-window
			// windows see it via `terminalInfo`.
			if (session.ws && session.ws.readyState === WebSocket.OPEN) {
				session.ws.send(JSON.stringify({ type: "rename", content: newName.trim() }));
			}
		}
	}

	// Context-menu command: split this tab's PTY into a new standalone window,
	// then close the local tab (the PTY keeps living in the registry).
	_ctxOpenInNewWindow() {
		const id = this._activeSessionId;
		if (!id) return;
		this.openInNewWindow(id);
		// Close the local tab without auto-creating a replacement — the PTY
		// lives on in the registry; the empty state offers to re-attach.
		const session = this._sessions.get(id);
		this.deleteTerminalSession(id, session?.tabItem || null);
	}

	// Context-menu command: adopt this tab's PTY into another window, then close
	// the local tab. `target` is "main" or a standalone instance id.
	_ctxAttachTo(target) {
		const key = this._activeSessionKey;
		const id = this._activeSessionId;
		if (!key) return;
		if (target === "main") {
			terminalSync.attachToMain(key);
		} else {
			terminalSync.attachToWindow(target, key);
		}
		// Close the local tab without auto-creating a replacement — the PTY
		// lives on in the registry; the empty state offers to re-attach.
		if (id) {
			const session = this._sessions.get(id);
			this.deleteTerminalSession(id, session?.tabItem || null);
		}
		// If this is a standalone window with no tabs left, close it.
		if (terminalSync.isStandalone && this._sessions.size === 0) {
			window.close();
		}
	}

	openTerminalInAgentSandbox(agentSessionId) {
		if (!agentSessionId) return;
		if (!this.conduitStatus?.isRunning) {
			window.modal?.toast?.("Conduit is not running — start it to open a sandboxed terminal.");
			return;
		}
		// Reveal the terminal drawer so the new tab is visible, matching the
		// other "open terminal here" triggers (file/chat context menus,
		// _openTerminalForSession).
		if (window.ui?.toggleDrawer) window.ui.toggleDrawer(true);
		this.createNewTerminalSession({
			sandboxMode: "attach",
			sandboxAttachSession: agentSessionId,
		});
	}

	/**
	 * Lists agent sessions whose shared sandbox is currently live, so the
	 * sandbox-mode dialog can offer them as attach targets. Sources:
	 *  1. Live sandbox instances from the backend (GET /api/sandbox via
	 *     wsGetSandboxStatus) — the authoritative list; instances persist for
	 *     their owners' lifetimes, so this covers sessions that have gone
	 *     idle but whose sticky sandbox is still alive.
	 *  2. In-memory agent sessions that captured a sandboxId (from their last
	 *     terminalInfo) — covers running sessions whose instance the status
	 *     call may have missed (e.g. backend just restarted).
	 * @returns {Promise<Array<{ id: string, name: string, sandboxId: string, live: boolean }>>}
	 */
	async listAttachableSandboxes() {
		const seen = new Map(); // agentSessionId -> entry
		// 1. Live instances from the backend. Owners are labels like
		//    "session:<agentSessionId>" or "terminal:<tabId>"; an agent
		//    session's sandbox is attachable by its session id.
		try {
			const status = await conduitClient.wsGetSandboxStatus();
			for (const inst of status?.instances || []) {
				const agentOwners = (inst.owners || [])
					.filter(o => typeof o === "string" && o.startsWith("session:"))
					.map(o => o.slice("session:".length));
				if (agentOwners.length === 0) continue;
				for (const sid of agentOwners) {
					const existing = seen.get(sid);
					if (!existing) {
						seen.set(sid, { id: sid, name: `Agent ${sid.slice(0, 8)}`, sandboxId: inst.id, live: true });
					} else {
						existing.live = true;
						existing.sandboxId = inst.id;
					}
				}
			}
		} catch (e) {
			// Backend unreachable or sandbox unsupported — fall back to the
			// in-memory list below; the attach attempt itself will report
			// "attach failed" via terminalInfo if it can't join.
		}
		// 2. In-memory agent sessions with a captured sandboxId (running
		//    sessions, or ones the status call didn't cover).
		const running = window.ui?.aiManager?.runningSessions;
		if (running) {
			for (const [id, entry] of running.entries()) {
				const s = entry?.instance?.session || entry?.session;
				if (s && s.sandboxId) {
					const existing = seen.get(id);
					if (existing) {
						existing.name = s.name || existing.name;
					} else {
						seen.set(id, { id, name: s.name || `Agent ${String(id).slice(0, 8)}`, sandboxId: s.sandboxId, live: false });
					}
				}
			}
		}
		return [...seen.values()];
	}

	/**
	 * Renders a compact audit trail of live sandbox instances into the
	 * sandbox-mode dialog's panel element. Each instance shows its recent
	 * shell spawns (newest first, capped) with the shell tool, pid, net vs
	 * air-gapped profile, and host wall time. The keeper cannot see per-command
	 * argv (user input flows through the pty master), so the finest grain
	 * available is the spawn itself. Sensitive-path hits are a soft signal
	 * (best-effort AppArmor DENIED attribution) and are shown only when present.
	 * @param {HTMLElement} panelEl - The panel element to render into.
	 */
	async _renderSandboxAudit(panelEl) {
		if (!panelEl) return;
		panelEl.empty();
		let status;
		try {
			status = await conduitClient.wsGetSandboxStatus();
		} catch (e) {
			const note = new Inline("Sandbox audit unavailable: " + (e?.message || e));
			note.classList.add("sandbox-audit-note");
			panelEl.append(note);
			return;
		}
		const instances = status?.instances || [];
		if (instances.length === 0) {
			const note = new Inline("No live sandboxes to audit.");
			note.classList.add("sandbox-audit-note");
			panelEl.append(note);
			return;
		}
		for (const inst of instances) {
			const block = new Block();
			block.classList.add("sandbox-audit-instance");
			const header = new Inline(inst.id);
			header.classList.add("sandbox-audit-id");
			block.append(header);
			const audits = inst.audits || [];
			if (audits.length === 0) {
				const empty = new Inline("No shell spawns recorded.");
				empty.classList.add("sandbox-audit-note");
				block.append(empty);
				panelEl.append(block);
				continue;
			}
			for (const entry of audits) {
				const row = new Block();
				row.classList.add("sandbox-audit-row");
				const meta = new Inline(
					`${entry.tool || "?"} · pid ${entry.pid ?? "?"}` +
					` · ${entry.net ? "networked" : "air-gapped"}`
				);
				meta.classList.add("sandbox-audit-meta");
				row.append(meta);
				const when = new Inline(entry.wallclock ? new Date(entry.wallclock).toLocaleString() : "");
				when.classList.add("sandbox-audit-time");
				row.append(when);
				if (entry.sensitivePathHit) {
					const hit = new Inline("denied: " + entry.sensitivePathHit);
					hit.classList.add("sandbox-audit-hit");
					row.append(hit);
				}
				block.append(row);
			}
			panelEl.append(block);
		}
	}

	/**
	 * Switches the active terminal session. Hides all other terminal containers and shows the selected one.
	 * @param {string} sessionId - The ID of the terminal session to switch to.
	 */
	switchTerminalSession(sessionId) {
		if (this._activeSessionId === sessionId) {
			// If already active, ensure it's visible and fitted, then return
			if (this._sessions.has(sessionId)) {
				const session = this._sessions.get(sessionId);
				if (session.containerElement.style.display === "none") {
					session.containerElement.style.display = "block"; // Only make content visible
				}
				this.fit();
				session.term.focus(); // Focus the terminal
			} else {
				this._activeSessionId = null;
			}
			this._updateSandboxButton();
			return;
		}
		this._sessions.forEach((session) => {
			session.containerElement.style.display = "none";
		});
		// Show the selected terminal container and update active session
		const newSession = this._sessions.get(sessionId);
		if (newSession) {
			newSession.containerElement.style.display = "block";
			this._activeSessionId = sessionId; // Update internal active session ID
			this.fit(); // Fit the newly visible terminal (before focusing)
			newSession.term.focus(); // Focus the newly active terminal
		} else {
			console.warn(`Attempted to switch to non-existent session: ${sessionId}`);
			this._activeSessionId = null; // Clear active session if not found
		}
		this._updateSandboxButton();
	}

	/**
	 * Updates the sandbox mode button (panel top-right chrome) to reflect the
	 * active terminal tab's sandbox state:
	 *  - unsandboxed: outline shield, neutral color
	 *  - sandboxed:   filled shield, neutral color
	 *  - attach:      filled shield, bronze (joined an agent session's sandbox)
	 */
	_updateSandboxButton() {
		if (!this.sandboxButton) return;
		const session = this._activeSessionId ? this._sessions.get(this._activeSessionId) : null;
		const mode = (session && session.sandboxMode) || "unsandboxed";
		const tabName = session && session.tabItem ? session.tabItem.name : "";
		this.sandboxButton.classList.toggle("sandbox-button--filled", mode !== "unsandboxed");
		this.sandboxButton.classList.toggle("sandbox-button--attached", mode === "attach");
		const label = mode === "attach"
			? "Sandbox mode: attached to agent sandbox"
			: mode === "sandboxed"
			? "Sandbox mode: sandboxed"
			: "Sandbox mode: unsandboxed";
		this.sandboxButton.title = tabName ? `${label} — ${tabName}` : label;
		if (session) {
			this.sandboxButton.removeAttribute("disabled");
		} else {
			this.sandboxButton.setAttribute("disabled", "");
		}
	}

	/**
	 * Deletes a terminal session, closing its WebSocket, disposing the xterm.js instance,
	 * and removing its associated DOM elements and tab.
	 * @param {string} sessionId - The ID of the session to delete.
	 * @param {TabItem} tab - The TabItem associated with the session.
	 * @param {Object} [options]
	 * @param {boolean} [options.noAutoCreate] - When true, do NOT auto-open a
	 *   fresh terminal if this was the last one. Used by "move" operations
	 *   (open-in-new-window / attach-to-elsewhere) where the PTY keeps living in
	 *   the registry and the source window should fall back to the empty state.
	 * @param {boolean} [options.sendClose] - When true, send a "close" message
	 *   over the WS before closing it, telling the backend to kill the PTY
	 *   immediately if this was the last subscriber. Used for explicit user
	 *   tab-close (X / middle-click). NOT used for move/attach flows or
	 *   network-drop disconnects (those rely on the idle timer).
	 */
	deleteTerminalSession(sessionId, tab, options = {}) {
		const session = this._sessions.get(sessionId);
		if (session) {
			this._disconnectSession(sessionId, options.sendClose === true); // Close WebSocket and dispose xterm.js
			session.containerElement.remove(); // Remove its dedicated DOM container
			this._sessions.delete(sessionId); // Remove from our internal map

			if (tab) {
				this.sessionTabBar.remove(tab); // Remove its tab from the TabBar
			}

			// If the deleted session was the active one, switch to another session
			if (this._activeSessionId === sessionId) {
				// The TabBar's remove method should handle activating the next tab,
				// which will then call switchTerminalSession and set the new active ID.
				// We just need to clear the old one here.
				this._activeSessionId = null;
			}
			// No more sessions: fall back to the empty state (which lists live
			// PTYs from the registry that can be re-attached).
			this._updateEmptyState();
			
		} else {
			console.warn(`Attempted to delete non-existent session: ${sessionId}`);
		}
	}

	/**
	 * Fits the currently active xterm.js terminal to its container.
	 * Should be called when the container size changes or visibility changes.
	 */
	fit() {
		// debounce this action
		clearTimeout(this._fitDebounce)
		this._fitDebounce = setTimeout(()=>{
			if (this._activeSessionId && this._sessions.has(this._activeSessionId)) {
				const activeSession = this._sessions.get(this._activeSessionId);
				// Only attempt to fit if the terminal instance and fit addon exist,
				// and its container is actually rendered (has an offsetParent and non-zero height).
				if (activeSession.term && activeSession.fitAddon && activeSession.containerElement.offsetParent !== null && activeSession.containerElement.clientHeight > 0) {
					activeSession.fitAddon.fit();
				}
			}
		}, 100)
	}

	/**
	 * Updates the name of a terminal tab based on the session's hostname and CWD.
	 * @param {string} sessionId - The ID of the session whose tab name needs updating.
	 */
	_updateTerminalTabName(sessionId) {
		const session = this._sessions.get(sessionId);
		if (session && session.tabItem) {
			// Respect a user-assigned name (set via rename); don't overwrite it.
			if (session.name) return;
			let tabDisplayName = `Terminal ${sessionId.split('-')[1]}`; // Default name
			let fullPathTooltip = '';

			if (session.hostname && session.cwd) {
				const pathSegments = session.cwd.split(/[\\/]/).filter(s => s !== ''); // Split by / or \ and remove empty
				if (pathSegments.length > 2) {
					tabDisplayName = `(${session.hostname}): .../${pathSegments[pathSegments.length - 2]}/${pathSegments[pathSegments.length - 1]}`;
				} else {
					tabDisplayName = `(${session.hostname}):${session.cwd}`;
				}
				fullPathTooltip = `(${session.hostname}):${session.cwd}`;
			}
			// Update the tab item's display name
			session.tabItem.name = tabDisplayName;
			session.tabItem.setAttribute('title', fullPathTooltip); // Add full path as a title attribute (tooltip)
		}
	}

	/**
	 * Renders/updates the sandbox badge on a terminal tab. Shows a bronze
	 * lock-icon chip (label lives in the tooltip: shared instance id, status
	 * and co-owners) when the tab is inside a (shared) namespace.
	 * @param {string} sessionId - The terminal session id.
	 */
	_updateSandboxBadge(sessionId) {
		const session = this._sessions.get(sessionId);
		if (!session || !session.tabItem) return;

		// Remove any existing badge
		const existing = session.tabItem.querySelector(".terminal-sandbox-badge");
		if (existing) existing.remove();

		const sbxId = session.sandboxId;
		const status = session.sandboxStatus;
		if (!sbxId || (status && status === "off")) return;

		const badge = document.createElement("span");
		badge.className = "terminal-sandbox-badge";
		const owners = Array.isArray(session.sandboxOwners) ? session.sandboxOwners : [];
		const ownerList = owners.length > 0 ? owners.join(", ") : "you";
		const shared = session.sandboxShared === true;
		// Profile chip: cloud = networked (cadence_sbx_net), lock = air-gapped
		// (cadence_sbx_shell). The icon + .net color variant make net vs
		// offline obvious at a glance on the tab.
		const net = session.sandboxProfile === "cadence_sbx_net";
		badge.classList.toggle("net", net);
		const icon = document.createElement("ui-icon");
		icon.textContent = net ? "cloud" : "lock";
		badge.append(icon);
		badge.title = `Sandbox ${sbxId} (${status})${net ? " — networked" : " — air-gapped"}${shared ? " — shared" : ""}\nCo-owners: ${ownerList}`;
		session.tabItem.append(badge);

		// The badge reflects live sandbox info; if this is the active tab,
		// the panel's sandbox button may need its state refreshed too.
		if (sessionId === this._activeSessionId) this._updateSandboxButton();
	}

	/**
	 * Shows a dialog to select this terminal tab's sandbox mode:
	 *  - unsandboxed: today's behavior (default)
	 *  - sandboxed: a shared namespace bound to the workspace folders
	 *  - attach: join an agent session's shared sandbox
	 * Reconnects the tab's WebSocket to apply the change.
	 */
	async _showSandboxModeDialog() {
		const sessionId = this._activeSessionId;
		const session = sessionId ? this._sessions.get(sessionId) : null;
		if (!session) {
			await window.modal.notice("Open a terminal tab first, then choose its sandbox mode.", "Sandbox Mode");
			return;
		}

		const modal = window.modal;
		modal.snapshot();
		modal.inner.innerHTML = `
			<h1>Sandbox Mode</h1>
			<p class="sandbox-mode-desc">Choose how this terminal connects. Changing the mode reconnects the terminal.</p>
			<div class="sandbox-mode-options">
				<label class="sandbox-mode-option"><input type="radio" name="sandbox-mode" value="unsandboxed" ${session.sandboxMode !== "sandboxed" && session.sandboxMode !== "attach" ? "checked" : ""}> <span><strong>Unsandboxed</strong> — direct shell, no namespace (default).</span></label>
				<label class="sandbox-mode-option"><input type="radio" name="sandbox-mode" value="sandboxed" ${session.sandboxMode === "sandboxed" ? "checked" : ""}> <span><strong>Sandboxed</strong> — shared Linux namespace bound to the workspace folders.</span></label>
				<label class="sandbox-mode-option"><input type="radio" name="sandbox-mode" value="attach" ${session.sandboxMode === "attach" ? "checked" : ""}> <span><strong>Attach to agent sandbox</strong> — join a running agent session's shared sandbox.</span></label>
			</div>
			<div class="sandbox-net-option">
				<label class="sandbox-mode-option"><input type="checkbox" id="sandbox-net-toggle" ${session.sandboxNet ? "checked" : ""}> <span><strong>Network access</strong> — run the shell in a networked namespace (<code>cadence_sbx_net</code>). Unchecked = air-gapped (<code>cadence_sbx_shell</code>).</span></label>
			</div>
			<div id="sandbox-audit-panel" class="sandbox-audit-panel"></div>
		`;
		this._renderSandboxAudit(modal.inner.querySelector("#sandbox-audit-panel"));
		modal.actionBar.empty();

		const attachSelect = document.createElement("select");
		attachSelect.className = "sandbox-attach-select";
		attachSelect.style.display = "none";
		modal.inner.append(attachSelect);

		// Populate the attach dropdown with agent sessions whose shared
		// sandbox is live: live instances from the backend (GET /api/sandbox,
		// covers idle sessions whose sticky sandbox persists) plus in-memory
		// sessions that captured a sandboxId from their last terminalInfo.
		let attachable = [];
		try {
			attachable = await this.listAttachableSandboxes();
		} catch (e) {
			console.warn("[TerminalManager] Failed to list attachable sandboxes:", e);
		}
		for (const { id, name, sandboxId, live } of attachable) {
			const opt = document.createElement("option");
			opt.value = id;
			opt.textContent = `${name || id} (${sandboxId}${live ? "" : ", possibly stale"})`;
			attachSelect.append(opt);
		}
		if (attachable.length === 0) {
			const hint = document.createElement("option");
			hint.disabled = true;
			hint.textContent = "No agent sandboxes are currently live.";
			attachSelect.append(hint);
		}
		if (session.sandboxMode === "attach") {
			// Preselect the previously-attached session if it's still offered.
			if (session.sandboxAttachSession && [...attachSelect.options].some(o => o.value === session.sandboxAttachSession)) {
				attachSelect.value = session.sandboxAttachSession;
			}
			attachSelect.style.display = "";
		}

		// Toggle the attach dropdown and the network option when the radio
		// selection changes. The net toggle only applies to the "sandboxed"
		// mode (the air-gapped vs networked profile choice); it is hidden for
		// unsandboxed and attach (attach inherits the target's net flag).
		const netOption = modal.inner.querySelector(".sandbox-net-option");
		modal.inner.querySelectorAll('input[name="sandbox-mode"]').forEach(radio => {
			radio.addEventListener("change", () => {
				attachSelect.style.display = radio.value === "attach" && radio.checked ? "" : "none";
				if (netOption) netOption.style.display = radio.checked && radio.value === "sandboxed" ? "" : "none";
			});
		});
		// Reflect the initial radio selection for the net option's visibility.
		if (netOption) {
			const initial = modal.inner.querySelector('input[name="sandbox-mode"]:checked');
			netOption.style.display = initial && initial.value === "sandboxed" ? "" : "none";
		}

		const okButton = new Button("Apply");
		okButton.classList.add("themed");
		const cancelButton = new Button("Cancel");
		cancelButton.classList.add("cancel");
		okButton.on("click", async () => {
			const selected = modal.inner.querySelector('input[name="sandbox-mode"]:checked');
			const mode = selected ? selected.value : "unsandboxed";
			session.sandboxMode = mode;
			// The net toggle only matters for the sandboxed mode; clear it for
			// unsandboxed/attach (attach inherits the target's net flag).
			const netToggle = modal.inner.querySelector("#sandbox-net-toggle");
			session.sandboxNet = mode === "sandboxed" && netToggle ? netToggle.checked : false;
			if (mode === "attach") {
				const target = attachSelect.value;
				if (!target) {
					window.modal.toast("No agent sessions with a live sandbox are available to attach to.");
					return;
				}
				session.sandboxAttachSession = target;
			} else {
				session.sandboxAttachSession = null;
			}
			this._updateSandboxButton();
			modal.hide(true);
			this._reconnectSession(sessionId);
		});
		cancelButton.on("click", () => modal.hide(false));
		modal.actionBar.append(okButton, cancelButton);
		await modal.show();
	}

	/**
	 * Reconnects a terminal session's WebSocket (to apply a sandbox mode change).
	 * @param {string} sessionId - The terminal session id.
	 */
	_reconnectSession(sessionId) {
		const session = this._sessions.get(sessionId);
		if (!session) return;
		try { session.ws?.close(); } catch (e) {}
		// Clear the PTY key so the backend spawns a fresh session with the
		// updated sandbox config instead of re-attaching to the old PTY.
		// The old PTY will be reaped by the registry idle timer.
		session.sessionKey = null;
		session.term.clear();
		const ws = this._connectWebSocket(sessionId, session.term);
		session.ws = ws;
	}

	/**
	 * Initializes the terminal panel. If no sessions exist, it creates the first one.
	 * If sessions exist, it ensures the currently active one is displayed and fitted.
	 * This method is intended to be called when the terminal sidebar panel becomes active.
	 */
	async connect() {
		this.terminalContainersWrapper.style.display = 'block'; // Show parent wrapper
		this._sessions.forEach(session => session.containerElement.style.display = 'none'); // Hide instances
		this.sessionTabBar.style.display = 'flex';
		
		if (this._sessions.size === 0) {
			if (this.conduitStatus.isRunning) {
				this.createNewTerminalSession();
			} else {
				this._emptyStateElement.style.display = 'flex';
			}
		} else {
			// Ensure an active session is selected if sessions exist
			if (!this._activeSessionId || !this._sessions.has(this._activeSessionId)) {
				this._activeSessionId = this._sessions.keys().next().value;
			}
			
			const session = this._sessions.get(this._activeSessionId);
			if (session) {
				// Activate the tab in the UI if it's not already active
				if (session.tabItem && !session.tabItem.hasAttribute("active")) {
					session.tabItem.click();
				}
				session.containerElement.style.display = 'block';
				this.fit();
				session.term.focus();
			}
		}
	}

	/**
	 * Loads settings from localStorage.
	 */
	_loadSettings() {
		const storedPrompt = localStorage.getItem('terminalPrompt');
		if (storedPrompt !== null) this.config.prompt = storedPrompt;
		
		const storedBgColor = localStorage.getItem('terminalBgColor');
		if (storedBgColor !== null) this.config.backgroundColor = storedBgColor;

		const storedFontSize = localStorage.getItem('terminalFontSize');
		if (storedFontSize !== null) this.config.fontSize = parseInt(storedFontSize);

		const storedDefaultDir = localStorage.getItem('terminalDefaultDir');
		if (storedDefaultDir !== null) this.config.defaultDir = storedDefaultDir;
	}

	/**
	 * Saves settings to localStorage.
	 */
	_saveSettings() {
		localStorage.setItem('terminalPrompt', this.config.prompt);
		localStorage.setItem('terminalBgColor', this.config.backgroundColor);
		localStorage.setItem('terminalFontSize', this.config.fontSize);
		localStorage.setItem('terminalDefaultDir', this.config.defaultDir);
	}

	_updateKeepAlive() {
		if (this.keepAliveIntervalId) {
			clearInterval(this.keepAliveIntervalId);
			this.keepAliveIntervalId = null;
		}
		if (this.config.keepAlive) {
			this.keepAliveIntervalId = setInterval(async () => {
				// Only ping if the panel is visible and conduit is running.
				if (this.panel.offsetParent && this.conduitStatus.isRunning) {
					try {
						// Use a short timeout to prevent hanging requests
						await fetch(this.conduitUpUrl, { signal: AbortSignal.timeout(500) });
						console.debug('Conduit keep-alive ping sent.');
					} catch (e) {
						console.debug('Keep-alive ping failed, conduit might be down.');
					}
				}
			}, 10000); // every 60 seconds
		}
	}

	/**
	 * Checks if the Conduit backend service is running and updates internal status.
	 */
	async _checkConduitStatus() {
		// Reset status before check, but preserve version info if server goes down.
		this.conduitStatus.isRunning = false;
		// Do not reset isInstalled here; we want to preserve the last known state if the server is down.
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 200); // Short timeout
		try {
			const response = await fetch(this.conduitUpUrl, { signal: controller.signal });
			clearTimeout(timeoutId);

			if (response.ok) { // Server is up, get authoritative status.
				const data = await response.json();
				this.conduitStatus.isRunning = true;
				this.conduitStatus.isInstalled = data.is_installed || false;
				this.conduitStatus.version = data.version || 'N/A';
				this.conduitStatus.mode = data.mode || 'unknown';
			} else { // Server is up but returned an error. Treat as not running.
				this.conduitStatus.isRunning = false;
			}
		} catch (error) {
			clearTimeout(timeoutId);
			this.conduitStatus.isRunning = false;
		}
	}

	_startPollingConduit() {
		if (this.isPolling) return;
		this.isPolling = true;
		
		this._pollingIntervalId = setInterval(async () => {
			// Stop if panel is hidden
			if (!this.panel.offsetParent) return this._stopPollingConduit();
			
			await this._checkConduitStatus();
			if (this.conduitStatus.isRunning) {
				this._stopPollingConduit();
				this.toggleSettingsPanel(false);
				
				// Now that it's running, re-run the full connection logic.
				this.connect();
			}
		}, 2000); // Poll every 2 seconds
	}

	_stopPollingConduit() {
		if (this._pollingIntervalId) {
			clearInterval(this._pollingIntervalId);
			this._pollingIntervalId = null;
		}
		this.isPolling = false;
	}

	async _installConduit(button) {
		button.textContent = 'Installing...';
		button.disabled = true;
		const downloadContainer = this.setupGuideElement.querySelector('#conduit-download-section');
		const actionsContainer = this.setupGuideElement?.querySelector('#conduit-actions-section');
		try {
			const response = await fetch(this.conduitInstallUrl);
			const outputText = await response.text();
			
			if (downloadContainer) { // Use the download container to show output
				let outputPre = actionsContainer.querySelector('.install-output');
				if (!outputPre) {
					outputPre = document.createElement('pre');
					outputPre.className = 'install-output';
					actionsContainer.append(outputPre);
				}
				outputPre.textContent = outputText;
			}
			if (!response.ok) {
				throw new Error(`Installation failed. Server responded with ${response.status}`);
			}
			
			button.textContent = 'Restarting Conduit...';
			localStorage.setItem('conduitInstalled', 'true'); // Set client-side flag
			this.config.autoLaunch = true;
			this._saveSettings();
			
			try { await fetch(this.conduitKillUrl); } catch (e) { /* Expected */ }
			await this._launchConduitViaProtocol();
			button.textContent = 'Waiting for restart...';
			this._startPollingConduit(); // Polling will detect the new instance and call connect().

		} catch (error) {
			console.error("Conduit installation failed:", error);
			button.textContent = 'Installation Failed (Retry)';
			button.disabled = false;
		}
	}

	/**
	 * Launches the Conduit helper via its protocol URL using a temporary iframe.
	 * This is async and includes a delay to allow the OS to process the request.
	 */
	async _launchConduitViaProtocol() {
		const iframe = document.createElement('iframe');
		iframe.style.display = 'none';
		document.body.appendChild(iframe);
		iframe.src = CONDUIT_PROTOCOL_URL;
		// The iframe is removed after a short delay to ensure the protocol launch is triggered.
		// await new Promise(resolve => setTimeout(() => { iframe.remove(); resolve(); }, 500));
		iframe.addEventListener("loaded", ()=>{ 
			console.debug("conduit:// loaded via iframe")
			iframe.remove()
		})
	}

	async _uninstallConduit(button) {
		button.textContent = 'Uninstalling...';
		button.disabled = true;

		// Terminate all open terminal sessions before uninstalling
		for (const [sessionId, session] of this._sessions.entries()) {
			this.deleteTerminalSession(sessionId, session.tabItem);
		}

		try { // Use Modal.notice for alerts
			const response = await fetch(this.conduitUninstallUrl);
			if (!response.ok) throw new Error(`Server responded with ${response.status}`);
			
			localStorage.removeItem('conduitInstalled'); // Clear client-side flag
			this.conduitStatus.isInstalled = false; // Update local state immediately
			try { await fetch(this.conduitKillUrl); } catch(e) { /* Expected to fail if server is already gone */ }
			Modal.notice("Conduit has been uninstalled and all terminal sessions have been closed.", "Uninstalled");
			this.toggleSettingsPanel(false);
		} catch (error) {
			console.error("Conduit uninstallation failed:", error);
			Modal.notice(`Uninstallation failed: <small>${error.message}</small>`, "Uninstallation Failed");
			button.textContent = 'Uninstall Conduit';
			button.disabled = false;
		}
	}

	_createSettingsPanel() {
		const panel = document.createElement("div")
		panel.className = "settings-panel-container" // Wrapper
		panel.style.display = 'none'; // Initially hidden

		const settingsContent = new SettingsPanel()
		panel.append(settingsContent)

		settingsContent.on("settings-saved", (e) => {
			this.config.prompt = e.detail["terminal-prompt"];
			this.config.backgroundColor = e.detail["terminal-bg-color"];
			this.config.fontSize = parseInt(e.detail["terminal-font-size"]);
			this.config.defaultDir = e.detail["terminal-default-dir"];
			this._saveSettings()
			this.toggleSettingsPanel(false); // Close the settings panel after saving
		})

		settingsContent.on("install-conduit", (e) => this._installConduit(e.detail.element))
		settingsContent.on("uninstall-conduit", async (e) => { // Make this callback async
			const confirmed = await Modal.confirm( // Use Modal.confirm
				'Confirm Uninstall',
					"Are you sure you want to uninstall the Conduit helper? This will close all active terminal sessions and stop the helper process."
				)
			if (confirmed) {
				this._uninstallConduit(e.detail.element)
			}
		})

		return panel;
	}

	async _renderSettingsPanel() {
		await this._checkConduitStatus(); // Get latest status

		const schema = [
			{ type: "text", id: "terminal-prompt", label: "Custom Prompt", text: "Custom PS1 prompt to forward to the server" },
			{ type: "text", id: "terminal-bg-color", label: "Background Color", text: "CSS color for the terminal background" },
			{ type: "number", id: "terminal-font-size", label: "Font Size", text: "Font size in pixels" },
			{
				type: "select",
				id: "terminal-default-dir",
				label: "Default Directory",
				options: [
					{ value: "home", text: "User Home" },
					{ value: "current", text: "Current File Directory" },
					{ value: "restore", text: "Last Used Directory" }
				]
			}
		]

		if (this.conduitStatus.isInstalled) {
			schema.push({
				type: "button",
				id: "uninstall-btn",
				label: "Uninstall",
				text: "Uninstall Conduit",
				className: "themed cancel",
				onClickEvent: "uninstall-conduit",
				help: "Remove the app and disable the protocol handler."
			})
		} else if (this.conduitStatus.isRunning) {
			schema.push({ type: "button", id: "install-btn", label: "Install Conduit", className: "themed", onClickEvent: "install-conduit" })
		}

		const values = {
			"terminal-prompt": this.config.prompt,
			"terminal-bg-color": this.config.backgroundColor,
			"terminal-font-size": this.config.fontSize,
			"terminal-default-dir": this.config.defaultDir
		}

		const panelContent = this.settingsPanel.querySelector("ui-settings-panel")
		panelContent.render(schema, values)
	}
	_createLoadingStateElement() {
		const el = document.createElement('div');
		el.className = 'terminal-background-element';
		el.innerHTML = `
			<div class="spinner-container">
				<div class="loading-spinner"></div>
			</div>
			<div class="caption">Connecting to Conduit...</div>
		`;
		el.style.display = 'none';
		return el;
	}
	/**
	 * Builds the empty-state panel. When there are no open tabs it lists the
	 * live PTY sessions still alive in the backend registry (with an Attach
	 * button per session) so a fresh window can re-join an existing shell.
	 */
	_createEmptyStateElement() {
		const el = document.createElement('div');
		el.className = 'terminal-background-element';
		el.style.display = 'none';

		const header = document.createElement('div');
		header.className = 'pty-empty-header';
		header.innerHTML = `
			<ui-icon style="font-size: 40px; opacity: 0.5;">terminal</ui-icon>
			<div class="caption">No active terminals</div>
		`;

		const list = document.createElement('div');
		list.className = 'pty-empty-list';

		el.append(header, list);
		this._ptyListElement = list;
		return el;
	}

	/**
	 * Fetches the live PTY sessions from the backend.
	 * @returns {Promise<Array>} session info objects ({key, subscribers, ...}).
	 */
	async listPtySessions() {
		try {
			const res = await fetch(`${this.baseUrl}/api/pty-sessions`);
			if (!res.ok) return [];
			const data = await res.json();
			return Array.isArray(data) ? data : [];
		} catch (e) {
			console.warn("Failed to fetch PTY sessions:", e);
			return [];
		}
	}

	/**
	 * Populates the empty-state list with live PTY sessions. Each row offers an
	 * "Attach" button (disabled when a local tab already holds that key).
	 */
	async _refreshPtyList() {
		const list = this._ptyListElement;
		if (!list) return;
		const sessions = await this.listPtySessions();
		const localKeys = new Set([...this._sessions.values()].map(s => s.sessionKey).filter(Boolean));
		list.replaceChildren();
		if (sessions.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'pty-empty-caption caption';
			empty.textContent = 'No live PTY sessions. Press Ctrl+N to create a new terminal.';
			list.append(empty);
			return;
		}
		for (const info of sessions) {
			const key = info.key;
			const attachedLocally = localKeys.has(key);
			const attachedElsewhere = !attachedLocally && (info.subscribers || 0) > 0;

			const row = document.createElement('div');
			row.className = 'pty-empty-row';

			const dot = document.createElement('span');
			dot.className = 'pty-status-dot';
			if (attachedLocally) dot.classList.add('local');
			else if (attachedElsewhere) dot.classList.add('remote');
			else dot.classList.add('idle');

			const label = document.createElement('span');
			label.className = 'pty-menu-label';
			const name = info.name || (key ? `${key.slice(0, 8)}...` : 'unknown');
			const path = info.cwd || '';
			label.textContent = path ? `${name}  ${path}` : name;

			row.append(dot, label);

			if (!attachedLocally) {
				row.addEventListener('click', () => {
					this.createNewTerminalSession({ attachKey: key });
				});
			} else {
				row.classList.add('pty-empty-row--disabled');
			}
			list.append(row);
		}
	}

	/**
	 * Shows/hides the empty-state panel based on whether any local tab is open,
	 * and refreshes the live PTY list when it becomes visible.
	 */
	_updateEmptyState() {
		const el = this._emptyStateElement;
		if (!el) return;
		if (this._sessions.size === 0) {
			el.style.display = 'flex';
			this._refreshPtyList();
			// Poll for new sessions from other windows
			if (!this._ptyListPoll) {
				this._ptyListPoll = setInterval(() => this._refreshPtyList(), 3000);
			}
		} else {
			el.style.display = 'none';
			if (this._ptyListPoll) {
				clearInterval(this._ptyListPoll);
				this._ptyListPoll = null;
			}
		}
	}
	toggleSettingsPanel(forceState=undefined) {
		if (window.ui && window.ui.openTerminalSettings) {
			window.ui.openTerminalSettings();
		}
	}
}

export default new TerminalManager();
