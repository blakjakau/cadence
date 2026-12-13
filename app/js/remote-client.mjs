// app/js/remote-client.mjs
// Standalone remote client page — connects to /ws/remote as role=client.
// Provides session list, chat view, prompt input, and real-time stream display.

import { Button, Block, Inline, Icon, Menu, MenuItem } from './elements.mjs';
import './elements/remote-session-settings.mjs';
import './elements/artifact-preview-panel.mjs';
import { ArtifactCache } from './elements/artifact-cache.mjs';

const md = window.markdownit({ html: true, linkify: true });

class RemoteClient {
	constructor() {
		this.ws = null;
		this.instanceId = crypto.randomUUID();
		this.connected = false;
		this.primaryCount = 0;
		this.activeSessionId = null;
		this.sessions = [];
		this.messages = new Map(); // sessionId -> [messages]
		this._streamingMessageId = null;
		this._streamingEl = null;
		this._pendingStreamUpdate = null;
		this._streamFrameScheduled = false;
		this._renderedLength = 0;
		this._lastToolCallCount = -1;
		this._settledText = "";
		this._visibleCount = 5;
		this._allItems = null;
		this._reconnectTimer = null;
		this._reconnectAttempts = 0;
		this._maxReconnectAttempts = 15;
		this._connections = [];
		this.autoScroll = true;
		this._remoteConfig = {
			allowedOrigins: [],
			enableRemoteClient: true,
			enableSessionSettings: true,
			allowRemotePrompts: true
		};

		// DOM refs
		this.elStatus = document.getElementById("connection-status");
		this.elSessionsPanel = document.getElementById("sessions-panel");
		this.elSessionsList = document.getElementById("sessions-list");

		// Custom element buttons (created in JS, appended to static containers)
		this.elBtnSessions = new Button("");
		this.elBtnSessions.icon = "chat";
		this.elBtnSessions.className = "header-btn";
		this.elBtnSessions.title = "Sessions";
		document.querySelector(".header-right").append(this.elBtnSessions);

		this.elBtnNewSession = new Button("");
		this.elBtnNewSession.icon = "add";
		this.elBtnNewSession.className = "header-btn";
		this.elBtnNewSession.title = "New session";
		this.elBtnNewSession.addEventListener("click", () => {
			this._pendingNewSession = true;
			this._send({ type: "create_session" });
		});
		document.querySelector(".panel-header-actions").append(this.elBtnNewSession);

		// Settings (update-rate) button + menu
		this.updateRate = this._loadUpdateRate();
		this.elBtnSettings = new Button("");
		this.elBtnSettings.icon = "settings";
		this.elBtnSettings.className = "header-btn";
		this.elBtnSettings.title = "Settings";
		this.elBtnSettings.id = "remoteRateBtn";
		document.querySelector(".header-right").prepend(this.elBtnSettings);

		this.elRateMenu = new Menu();
		this.elRateMenu.setAttribute("attachTo", "#remoteRateBtn");
		this.elRateMenu.setAttribute("slim", "");
		this.elRateMenu.addEventListener("click", (e) => {
			const item = e.target?.closest?.("ui-menu-item");
			const rate = item?.getAttribute("rate");
			if (rate) this._setUpdateRate(rate);
		});
		document.body.append(this.elRateMenu);
		this._buildRateMenu();

		// Session settings fly-out (gear) — separate from the update-rate menu.
		this.elBtnSessionSettings = new Button("");
		this.elBtnSessionSettings.icon = "tune";
		this.elBtnSessionSettings.className = "header-btn";
		this.elBtnSessionSettings.title = "Session settings";
		this.elBtnSessionSettings.addEventListener("click", () => this._toggleSessionSettings());
		document.querySelector(".header-right").prepend(this.elBtnSessionSettings);

		this._sessionSettings = document.createElement("remote-session-settings");
		this._sessionSettings.addEventListener("change", (e) => {
			if (e.detail && e.detail.flags) this._sendSessionSettings(e.detail.flags);
		});
		document.body.append(this._sessionSettings);

		// Blanking backdrop behind open sidebars; click to dismiss.
		this.elSidebarBackdrop = document.getElementById("sidebar-backdrop");
		this.elSidebarBackdrop.addEventListener("click", () => this._dismissSidebars());

		// Artifact preview fly-out.
		this._artifactPanel = document.createElement("artifact-preview-panel");
		this._artifactPanel.cache = new ArtifactCache();
		document.body.append(this._artifactPanel);
		// Hook show/hide to refresh the sidebar backdrop.
		const origShow = this._artifactPanel.show.bind(this._artifactPanel);
		const origHide = this._artifactPanel.hide.bind(this._artifactPanel);
		this._artifactPanel.show = () => { origShow(); this._refreshBackdrop(); };
		this._artifactPanel.hide = () => { origHide(); this._refreshBackdrop(); };

		const inputRow = document.querySelector(".input-row");
		this.elBtnStop = new Button();
		this.elBtnStop.icon = "stop";
		this.elBtnStop.className = "input-btn hidden";
		this.elBtnStop.title = "Stop";
		inputRow.prepend(this.elBtnStop);

		this.elBtnSend = new Button("");
		this.elBtnSend.icon = "send";
		this.elBtnSend.className = "input-btn send-btn";
		this.elBtnSend.title = "Send";
		inputRow.append(this.elBtnSend);
		this.elChatMessages = document.getElementById("chat-messages");
		this.elPromptInput = document.getElementById("prompt-input");
		this.elActiveSessionLabel = document.getElementById("active-session-label");
		this.elAvatar = document.getElementById("cadence-avatar");

		// Scroll-to-bottom FAB
		this.elScrollFab = document.createElement("button");
		this.elScrollFab.className = "scroll-fab hidden";
		this.elScrollFab.title = "Scroll to bottom";
		this.elScrollFab.innerHTML = '<span class="material-icons">arrow_downward</span>';
		this.elScrollFab.addEventListener("click", () => {
			this._setAutoScroll(true);
		});
		document.getElementById("chat-area").append(this.elScrollFab);
	}

	init() {
		this._bindEvents();
		this._connect();
	}

	// --- WebSocket ---

	_connect() {
		if (this._reconnectTimer) clearTimeout(this._reconnectTimer);

		const protocol = location.protocol === "https:" ? "wss:" : "ws:";
		const url = `${protocol}//${location.host}/ws/remote?role=client&instanceId=${this.instanceId}`;

		this._setStatus("connecting");
		const ws = new WebSocket(url);
		this.ws = ws;

		ws.onopen = () => {
			this.connected = true;
			this._reconnectAttempts = 0;
			this._setStatus("connected");
			ws.send(JSON.stringify({ type: "connect", role: "client", instanceId: this.instanceId }));
			ws.send(JSON.stringify({ type: "set_rate", rate: RemoteClient._rateToInt(this.updateRate) }));
			ws.send(JSON.stringify({ type: "get_app_config" }));
			// After a reconnect, refresh the active session so any turns that
			// completed while we were offline are shown. The session_data
			// response re-renders the active session.
			//
			// If the page went inactive mid-stream (last frame wasn't a "done"),
			// an in-flight stream snapshot can arrive before the stored session
			// data — rendering it would create the live turn on a partial chat
			// and let it join the old mid-segment. Defer stream rendering until
			// the session storage (latest turns) has been rendered.
			if (this.activeSessionId) {
				this._awaitingSessionRender = true;
				this._send({ type: "get_session", sessionId: this.activeSessionId });
			}
		};

		ws.onmessage = (event) => {
			try {
				const msg = JSON.parse(event.data);
				this._handleMessage(msg);
			} catch (e) {
				console.warn("[RemoteClient] Parse error:", e);
			}
		};

			ws.onclose = () => {
			// Discard any unrendered update so a stale snapshot isn't applied
			// after reconnect.
			this._pendingStreamUpdate = null;
			this._streamFrameScheduled = false;
			this.connected = false;
			this._setStatus("disconnected");
			this._scheduleReconnect();
		};

		ws.onerror = () => {
			// onclose will follow
		};
	}

	_scheduleReconnect() {
		if (this._reconnectAttempts >= this._maxReconnectAttempts) {
			console.warn("[RemoteClient] Max reconnect attempts reached");
			return;
		}
		this._reconnectAttempts++;
		const delay = Math.min(1000 * Math.pow(2, this._reconnectAttempts - 1), 30000);
		this._reconnectTimer = setTimeout(() => this._connect(), delay);
	}

	_send(data) {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(data));
		}
	}

	// --- Settings (update rate) ---

	// Allowed rates: 1, 2, 3, 4 updates/sec, or "realtime" (unthrottled).
	static _UPDATE_RATES = ["1", "2", "3", "4", "realtime"];

	// Convert a UI rate string to the backend integer (0 = realtime).
	static _rateToInt(rate) {
		return rate === "realtime" ? 0 : parseInt(rate, 10);
	}

	_loadUpdateRate() {
		try {
			const v = localStorage.getItem("cadence_remote_update_rate");
			if (RemoteClient._UPDATE_RATES.includes(v)) return v;
		} catch (e) { /* ignore */ }
		return "4"; // default
	}

	_saveUpdateRate(rate) {
		try {
			localStorage.setItem("cadence_remote_update_rate", rate);
		} catch (e) { /* ignore */ }
	}

	_buildRateMenu() {
		for (const rate of RemoteClient._UPDATE_RATES) {
			const item = new MenuItem(rate === "realtime" ? "Realtime" : `${rate}/s`);
			item.setAttribute("rate", rate);
			if (rate === this.updateRate) item.setAttribute("icon", "done");
			this.elRateMenu.append(item);
		}
	}

	_setUpdateRate(rate) {
		if (!RemoteClient._UPDATE_RATES.includes(rate)) return;
		this.updateRate = rate;
		this._saveUpdateRate(rate);
		this._send({ type: "set_rate", rate: RemoteClient._rateToInt(rate) });
		// Reflect selection in the menu
		this.elRateMenu.querySelectorAll("ui-menu-item").forEach((el) => {
			if (el.getAttribute("rate") === rate) {
				el.setAttribute("icon", "done");
				el._icon.innerHTML = "done";
			} else {
				el.removeAttribute("icon");
				el._icon.innerHTML = "";
			}
		});
	}

	// --- Message Handling ---

	_handleMessage(msg) {
		switch (msg.type) {
			case "connected":
				this.primaryCount = msg.primaries || 0;
				this._updateNoPrimaryWarning();
				this._requestSessions();
				break;
			case "primary_connected":
				this.primaryCount = msg.primaries || 0;
				this._updateNoPrimaryWarning();
				// If we have no sessions yet (connected before primary), re-request
				if (this.sessions.length === 0) {
					this._requestSessions();
				}
				break;
			case "primary_disconnected":
				this.primaryCount = msg.primaries || 0;
				this._updateNoPrimaryWarning();
				break;
			case "sessions":
			case "sessions_response":
				this.sessions = msg.sessions || [];
				if (msg.connections) this._connections = msg.connections;
				this._openSessionIds = new Set(msg.openSessionIds || []);
				this._renderSessionList();
				if (this._pendingNewSession) {
					this._pendingNewSession = false;
					if (msg.activeSessionId) this._openSession(msg.activeSessionId);
				} else {
					this._autoResume(msg.activeSessionId);
				}
				break;
			case "session_data":
				this._handleSessionData(msg);
				break;
			case "session_data_response":
				// Full session update after approval action — refresh local store
				if (msg.sessionId === this.activeSessionId && !this._streamingEl) {
					this._handleSessionData(msg);
				}
				break;
			case "stream_update":
				this._handleStreamUpdate(msg);
				break;
			case "tool_status":
				this._handleToolStatus(msg);
				break;
			case "done":
				// A done frame must never be processed before its predecessor
				// stream update has rendered (it holds the final tool-call params,
				// content, etc.). Flush any pending update synchronously first.
				this._flushPendingStream();
				this._handleDone(msg);
				break;
			case "error":
				this._handleError(msg);
				break;
			case "session_settings_response":
				this._handleSessionSettingsResponse(msg);
				break;
			case "artifact_response":
				this._handleArtifactResponse(msg);
				break;
			case "app_config_update":
			case "app_config_response":
				this._handleAppConfig(msg);
				break;
			case "remote_disabled":
				this._handleRemoteDisabled();
				break;
		}
	}

	_handleAppConfig(msg) {
		this._remoteConfig = {
			allowedOrigins: msg.allowedOrigins || [],
			enableRemoteClient: msg.enableRemoteClient !== false,
			enableSessionSettings: msg.enableSessionSettings !== false,
			allowRemotePrompts: msg.allowRemotePrompts !== false
		};
		this._applyRemoteConfig();
	}

	_applyRemoteConfig() {
		const cfg = this._remoteConfig;

		// Toggle session settings button visibility; close panel if disabled
		if (this.elBtnSessionSettings) {
			this.elBtnSessionSettings.classList.toggle("hidden", !cfg.enableSessionSettings);
		}
		if (!cfg.enableSessionSettings && this._sessionSettings?.classList.contains("open")) {
			this._sessionSettings.hide();
		}

		// Toggle prompt input visibility
		const inputArea = document.getElementById("input-area");
		if (inputArea) {
			inputArea.classList.toggle("hidden", !cfg.allowRemotePrompts);
		}

		// If remote client is disabled, show a full "unavailable" view.
		// We keep references to the original children so we can restore them
		// when remote access is re-enabled (they'd otherwise be detached).
		const remoteMain = document.getElementById("remote-main");
		if (!cfg.enableRemoteClient) {
			if (remoteMain && !this._unavailableView) {
				// Preserve original children before detaching them
				this._originalMainChildren = [...remoteMain.children];
				const view = document.createElement("div");
				view.id = "remote-unavailable";
				view.className = "remote-unavailable";
				view.innerHTML = `<span class="material-icons">lock</span>
					<h2>Remote Access Disabled</h2>
					<p>Remote access has been disabled by the workspace owner.</p>`;
				this._unavailableView = view;
				remoteMain.replaceChildren(view);
			}
		} else if (this._unavailableView && remoteMain) {
			// Restore the normal layout from the preserved references
			remoteMain.replaceChildren(...(this._originalMainChildren || []));
			this._unavailableView = null;
			this._originalMainChildren = null;
		}

		// Update the session settings panel with allowed origins
		if (this._sessionSettings) {
			this._sessionSettings.allowedOrigins = cfg.allowedOrigins;
		}
	}

	/**
	 * Handles the "remote_disabled" message from the relay, indicating that
	 * remote access has been disabled while this client was connected.
	 * Updates the UI to show a disabled state; the WS will be closed by the server.
	 */
	_handleRemoteDisabled() {
		if (!this._remoteConfig) this._remoteConfig = {};
		this._remoteConfig.enableRemoteClient = false;
		this._applyRemoteConfig();
	}

	// --- Session settings ---

	_toggleSessionSettings() {
		const s = this._sessionSettings;
		if (s.classList.contains("open")) {
			s.hide();
			this._refreshBackdrop();
		} else {
			// Load current flags from the active session before showing.
			const session = this.sessions.find(x => x.id === this.activeSessionId) || {};
			s.session = { ...session };
			s.connections = this._connections;
			s.show();
			this._refreshBackdrop();
		}
	}

	// --- Sidebar / backdrop management ---

	_anySidebarOpen() {
		return this.elSessionsPanel?.classList.contains("open") ||
			this._sessionSettings?.classList.contains("open") ||
			this._artifactPanel?.classList.contains("open");
	}

	_refreshBackdrop() {
		this.elSidebarBackdrop?.classList.toggle("visible", this._anySidebarOpen());
	}

	_dismissSidebars() {
		if (this.elSessionsPanel?.classList.contains("open")) this._closeSessionsPanel();
		if (this._sessionSettings?.classList.contains("open")) this._sessionSettings.hide();
		if (this._artifactPanel?.classList.contains("open")) this._artifactPanel.hide();
		this._refreshBackdrop();
	}

	_openSessionsPanel() {
		this.elSessionsPanel.classList.add("open");
		this._refreshBackdrop();
	}

	_closeSessionsPanel() {
		this.elSessionsPanel.classList.remove("open");
		this._refreshBackdrop();
	}

	_sendSessionSettings(flags) {
		if (!this.activeSessionId) return;
		this._send({
			type: "set_session_settings",
			sessionId: this.activeSessionId,
			flags,
		});
	}

	_handleSessionSettingsResponse(msg) {
		if (msg.connections) this._connections = msg.connections;
		if (msg.sessionId && msg.session) {
			const idx = this.sessions.findIndex(s => s.id === msg.sessionId);
			if (idx !== -1) this.sessions[idx] = { ...this.sessions[idx], ...msg.session };
			// Only update the visible panel if this is the active session on remote.
			if (msg.sessionId === this.activeSessionId) {
				this._sessionSettings.session = { ...this._sessionSettings.session, ...msg.session };
				this._sessionSettings.connections = this._connections;
			}
		}
	}

	// --- Artifact preview ---

	openArtifact(path) {
		if (!path) return;
		// If already cached, render immediately; otherwise request from primary.
		const cached = this._artifactPanel.cache.list().find(i => i.path === path);
		if (cached) {
			this._artifactPanel.show();
			this._artifactPanel.render({ path, content: cached.content, type: cached.type });
		} else {
			this._send({ type: "get_artifact", path });
		}
	}

	_handleArtifactResponse(msg) {
		if (!msg.path) return;
		this._artifactPanel.show();
		this._artifactPanel.render({ path: msg.path, content: msg.content, type: msg.artifactType });
	}

	_requestSessions() {
		this._send({ type: "list_sessions" });
	}

	// Auto-resume: on first session list, open the session the editor had active.
	_autoResume(activeSessionId) {
		// Only resume once, when the user hasn't chosen a session yet.
		if (this.activeSessionId || !activeSessionId) return;
		// The reported session must exist in the list.
		if (!this.sessions.some(s => s.id === activeSessionId)) return;
		this._openSession(activeSessionId);
	}

	// --- Session Data ---

	_handleSessionData(msg) {
		const { sessionId, session } = msg;
		if (!session) return;

		// Store messages from session — preserve type for tool response visibility logic
		const messages = (session.messages || [])
			.filter(m => m.type !== "file_context" && m.type !== "cycle_summary" && m.type !== "system_message")
		.map(m => ({
				id: m.id,
				type: m.type,
				role: this._mapMessageType(m.type),
				content: m.content || "",
				toolCalls: m.toolCalls || null,
				thought: m.thought || "",
				thoughtDurationMs: m.thoughtDurationMs !== undefined ? m.thoughtDurationMs : undefined,
				createdAt: m.createdAt,
				// Preserve fields needed for command cards
				command: m.command || null,
				status: m.status || null,
				output: m.output || null,
				sandboxId: m.sandboxId || null,
				planStatus: m.planStatus || null
			}));
		this.messages.set(sessionId, messages);

		// If this is the active session, re-render (skip if streaming is active to avoid wiping the stream element)
		if (sessionId === this.activeSessionId && !this._streamingEl) {
			this._renderMessages(sessionId);
			// Session storage has been rendered — allow deferred stream updates
			// (held back since reconnect) to render on top of the fresh history.
			if (this._awaitingSessionRender) {
				this._awaitingSessionRender = false;
				this._flushPendingStream();
			}
		}
	}

	_mapMessageType(type) {
		switch (type) {
			case "model": return "assistant";
			case "user": return "user";
			case "error": return "error";
			case "agent_command_output":
			case "agent_command_approval":
			case "tool_response": return "tool";
			case "pending": return "user";
			default: return "assistant";
		}
	}

	// --- Streaming ---

	// Stream updates carry a cumulative fullResponse, so they are idempotent
	// snapshots. We coalesce them into a single rAF: each new update simply
	// replaces the unprocessed one. A "done" frame is the exception — it must
	// see the rendered state of the last update, so it force-flushes first.
	_handleStreamUpdate(msg) {
		this._pendingStreamUpdate = msg;
		if (this._streamFrameScheduled) return;
		this._streamFrameScheduled = true;
		requestAnimationFrame(() => {
			this._streamFrameScheduled = false;
			this._flushPendingStream();
		});
	}

	// Render the latest buffered stream update (if any). Idempotent — safe to
	// call from both the rAF callback and a force-flush from _handleDone.
	_flushPendingStream() {
		const msg = this._pendingStreamUpdate;
		if (!msg) return;
		this._pendingStreamUpdate = null;
		this._renderStreamUpdate(msg);
	}

	_renderStreamUpdate(msg) {
		const { sessionId, messageId, fullResponse, updateData } = msg;

		// After a reconnect, defer stream rendering until the stored session
		// (latest turns) has been rendered — otherwise an in-flight snapshot
		// would create the live turn on a partial chat and join the old
		// mid-segment. The pending update is re-flushed once the gate clears.
		if (this._awaitingSessionRender) {
			this._pendingStreamUpdate = msg;
			return;
		}

		// Auto-follow: if a new stream starts for a non-active session, switch to it
		if (sessionId !== this.activeSessionId) {
			if (this._streamingMessageId !== messageId) {
				// New stream for a different session â follow it
				this._followSession(sessionId);
			} else {
				// Still streaming the same message but session changed â shouldn't happen, just return
				return;
			}
		}

		this._setAvatarState("streaming");
		this._setStopVisible(true);

		// Create or update the streaming message element
		if (this._streamingMessageId !== messageId) {
			// New streaming message — create as a turn (chips in header, text in body)
			this._streamingMessageId = messageId;
			this._renderedLength = 0;
			this._lastToolCallCount = -1;
			this._settledText = "";
			this._renderedToolCallIds = new Map();
			this._streamingEl = this._createTurnEl({
				header: { id: messageId, content: fullResponse, toolCalls: updateData.toolCalls, thought: updateData.thought },
				children: []
			}, true);
			this.elChatMessages.append(this._streamingEl);
			// Ensure the live streaming turn is the only expanded one
			this._collapseAllButLast();
			this._scrollToBottom();
		} else {
			// Update existing streaming element
			this._updateMessageContent(this._streamingEl, fullResponse, updateData);
			this._scrollToBottom();
		}

		// Track last stream content for storage on done
		this._lastStreamContent = { text: fullResponse, toolCalls: updateData.toolCalls };
	}

	// Switch the remote client display to a session WITHOUT notifying the primary
	// (used for auto-following streams initiated from the editor)
	_followSession(sessionId) {
		this.activeSessionId = sessionId;
		this._streamingMessageId = null;
		this._streamingEl = null;
		this._lastStreamContent = null;

		// Update active session label
		const session = this.sessions.find(s => s.id === sessionId);
		this.elActiveSessionLabel.textContent = session ? session.name : sessionId;
		this.elActiveSessionLabel.classList.remove("hidden");

		// Update session list highlight
		this._renderSessionList();

		// Close sessions panel
		this._closeSessionsPanel();

		// Request session history (but do NOT send open_session â primary is already on it)
		this._send({ type: "get_session", sessionId });

		// Clear chat and render what we have
		this._renderMessages(sessionId);
	}

	_handleDone(msg) {
		const { sessionId, messageId } = msg;

		if (sessionId !== this.activeSessionId) return;

		// Store the completed message with the last tracked content
		const msgs = this.messages.get(sessionId) || [];
		const existing = msgs.find(m => m.id === messageId);
		if (!existing && this._lastStreamContent) {
			const modelMsg = {
				id: messageId,
				type: "model",
				role: "assistant",
				content: this._lastStreamContent.text,
				toolCalls: this._lastStreamContent.toolCalls,
				createdAt: Date.now()
			};
			// Append at the end (chronological order). Tool messages (command
			// outputs) are appended to session.messages during the agent loop,
			// before "done" fires — so the model message must come after them.
			// Inserting after the last user message would place the model message
			// BEFORE the tool messages, hoisting them into the wrong turn.
			msgs.push(modelMsg);
			this.messages.set(sessionId, msgs);
		}

		// Finalize the streaming element in place (no re-render)
		if (this._streamingEl) {
			this._streamingEl.classList.remove("streaming");
			// Defensive: ensure tool cards show the final (complete) args before
			// we clear the tracked state. The rAF flush above normally covers this,
			// but guard against the last update's args not yet being applied.
			const finalToolCalls = this._lastStreamContent?.toolCalls;
			if (finalToolCalls && finalToolCalls.length > 0) {
				this._renderToolCards(this._streamingEl, finalToolCalls);
			}
			// NOTE: We do NOT blindly set all cards to SUCCESS here.
			// Tool execution happens AFTER the model response completes,
			// so tool_status messages arrive after this done. They update
			// individual cards via _renderedToolCallIds (kept alive below).
		}
		this._streamingMessageId = null;
		this._streamingEl = null;
		this._lastStreamContent = null;
		// Keep _renderedToolCallIds alive — tool_status messages arrive after
		// done (tools execute post-response) and need to find cards by id.
		// It'll be replaced when the next streaming turn starts.

		// If the done message carries a pending approval, add it to the session
		// and render it in chat for user interaction
		if (msg.approval) {
			const approval = msg.approval;
			const allMsgs = this.messages.get(sessionId) || [];
			if (!allMsgs.find(m => m.id === approval.id)) {
				allMsgs.push(approval);
				this.messages.set(sessionId, allMsgs);
			}
			const approvalEl = this._createApprovalCard(approval);
			if (approvalEl) {
				this.elChatMessages.append(approvalEl);
			}
		}

		this._setInputEnabled(true);
		this._setStopVisible(false);
		this._setAvatarState("idle");
		this._scrollToBottom();
	}

	_handleToolStatus(msg) {
		const { sessionId, toolCallId, success } = msg;
		if (sessionId !== this.activeSessionId) return;

		// Find the tool card element via the rendered map
		const card = this._renderedToolCallIds?.get(toolCallId);
		if (card) {
			const status = success ? "success" : "failed";
			card.classList.remove("status-invoked", "status-success", "status-failed");
			card.classList.add(`status-${status}`);
			const badge = card.querySelector(".tool-card-badge");
			if (badge) badge.textContent = success ? "SUCCESS" : "FAILED";
		}

		// Update the stored message's toolCalls status so re-renders are correct
		const msgs = this.messages.get(sessionId) || [];
		for (const m of msgs) {
			if (m.toolCalls) {
				const tc = m.toolCalls.find(t => {
					const fc = t.functionCall || t.function || t;
					return (fc.id || t.id) === toolCallId;
				});
				if (tc) {
					tc.status = success ? "success" : "failed";
				}
			}
		}

		// Update the turn title (chips) to reflect the new status
		const turnEl = card?.closest(".model-turn");
		if (turnEl) {
			const summary = turnEl.querySelector(".model-turn-header .turn-summary");
			if (summary && msg.messageId) {
				const modelMsg = msgs.find(m => m.id === msg.messageId);
				if (modelMsg) {
					summary.innerHTML = this._buildTurnSummary(modelMsg);
				}
			}
		}
	}

	_handleError(msg) {
		const { sessionId, message } = msg;

		if (sessionId && sessionId !== this.activeSessionId) return;

		// Show error in chat
		const errorEl = this._createMessageEl("assistant", `⚠️ ${message}`);
		errorEl.classList.add("error-message");
		this.elChatMessages.append(errorEl);
		this._scrollToBottom();

		this._streamingMessageId = null;
		this._streamingEl = null;
		this._setInputEnabled(true);
		this._setStopVisible(false);
		this._setAvatarState("idle");
	}

	// --- UI: Session List ---

	_renderSessionList() {
		this.elSessionsList.innerHTML = "";

		if (this.sessions.length === 0) {
			const empty = document.createElement("div");
			empty.className = "sessions-empty";
			empty.textContent = "No sessions yet";
			this.elSessionsList.append(empty);
			return;
		}

		// Sort by lastModified descending
		const sorted = [...this.sessions].sort((a, b) => {
			return new Date(b.lastModified || 0) - new Date(a.lastModified || 0);
		});

		// Split into open (on primary) and historical
		const openSessions = sorted.filter(s => this._openSessionIds?.has(s.id));
		const historicalSessions = sorted.filter(s => !this._openSessionIds?.has(s.id));

		const renderItem = (session, isOpen) => {
			const item = document.createElement("div");
			item.className = "session-item" + (session.id === this.activeSessionId ? " active" : "");
			item.dataset.sessionId = session.id;

			const icon = document.createElement("span");
			icon.className = "material-icons";
			icon.textContent = session.agentMode ? "smart_toy" : "chat";

			const info = document.createElement("div");
			info.className = "session-info";

			const name = document.createElement("div");
			name.className = "session-name";
			name.textContent = session.name || "Untitled";

			const meta = document.createElement("div");
			meta.className = "session-meta";
			meta.textContent = this._formatDate(session.lastModified);

			info.append(name, meta);

			item.append(icon, info);
			item.addEventListener("click", () => this._openSession(session.id));

			// Archive button for open sessions
			if (isOpen) {
				const archiveBtn = document.createElement("span");
				archiveBtn.className = "material-icons session-archive-btn";
				archiveBtn.textContent = "archive";
				archiveBtn.title = "Archive session";
				archiveBtn.addEventListener("click", (e) => {
					e.stopPropagation();
					this._archiveSession(session.id);
				});
				item.append(archiveBtn);
			}

			return item;
		};

		// Open sessions at top
		for (const session of openSessions) {
			this.elSessionsList.append(renderItem(session, true));
		}

		// Separator between open and historical
		if (openSessions.length > 0 && historicalSessions.length > 0) {
			const sep = document.createElement("div");
			sep.className = "session-separator";
			this.elSessionsList.append(sep);
		}

		// Historical sessions
		for (const session of historicalSessions) {
			const item = renderItem(session, false);
			item.classList.add("historical");
			this.elSessionsList.append(item);
		}
	}

	_openSession(sessionId) {
		this.activeSessionId = sessionId;
		this._streamingMessageId = null;
		this._streamingEl = null;

		// Update active session label
		const session = this.sessions.find(s => s.id === sessionId);
		this.elActiveSessionLabel.textContent = session ? session.name : sessionId;
		this.elActiveSessionLabel.classList.remove("hidden");

		// Update session list highlight
		this._renderSessionList();

		// Close sessions panel
		this._closeSessionsPanel();

		// Request session data
		this._send({ type: "open_session", sessionId });
		this._send({ type: "get_session", sessionId });

		// Clear chat and render what we have
		this._renderMessages(sessionId);
	}

	_archiveSession(sessionId) {
		this._closeSessionsPanel();
		this._send({ type: "archive_session", sessionId });
		// Optimistic: remove from open list locally, will be confirmed by sessions_response
	}

	// --- UI: Messages ---

	_renderMessages(sessionId) {
		const msgs = this.messages.get(sessionId) || [];

		if (msgs.length === 0) {
			this.elChatMessages.innerHTML = "";
			const empty = document.createElement("div");
			empty.className = "empty-state";
			empty.innerHTML = `<span class="material-icons">chat_bubble_outline</span><p>No messages yet. Send a prompt to begin.</p>`;
			this.elChatMessages.append(empty);
			this._allItems = null;
			this._visibleCount = 5;
			return;
		}

		// Build the full items array (each item is a user msg or a turn)
		const items = [];
		let currentTurn = null;
		for (const msg of msgs) {
			if (msg.role === "assistant" || msg.role === "error") {
				currentTurn = { header: msg, children: [] };
				items.push({ type: "turn", turn: currentTurn });
			} else if (msg.role === "user") {
				currentTurn = null;
				items.push({ type: "user", msg });
			} else if (msg.role === "tool" && currentTurn) {
				currentTurn.children.push(msg);
			} else {
				items.push({ type: "other", msg });
			}
		}

		this._allItems = items;
		this._visibleCount = Math.min(5, items.length);
		this._renderVisibleItems(sessionId);
	}

	_renderVisibleItems(sessionId) {
		this.elChatMessages.innerHTML = "";
		const items = this._allItems || [];
		const visible = items.slice(-this._visibleCount);
		const hiddenCount = items.length - this._visibleCount;

		// "Show more" banner
		if (hiddenCount > 0) {
			const banner = document.createElement("div");
			banner.className = "show-more-banner";
			const revealCount = Math.min(10, hiddenCount);
			banner.innerHTML = `<span class="material-icons">expand_less</span> Show ${revealCount} older messages`;
			banner.addEventListener("click", () => {
				this._visibleCount += revealCount;
				this._renderVisibleItems(sessionId);
			});
			this.elChatMessages.append(banner);
		}

		// Render visible items
		for (const item of visible) {
			if (item.type === "turn") {
				this.elChatMessages.append(this._createTurnEl(item.turn, false));
			} else {
				this.elChatMessages.append(this._createMessageEl(item.msg));
			}
		}

		// Expand the last turn (most recent)
		const allTurns = this.elChatMessages.querySelectorAll(".turn");
		if (allTurns.length > 0) {
			allTurns[allTurns.length - 1].setAttribute("expanded", "");
		}

		this._scrollToBottom();
	}

	_createTurnEl(turn, isLast) {
		const wrapper = new Block();
		wrapper.className = "message assistant turn model-turn-block";
		wrapper.dataset.messageId = turn.header.id;
		if (isLast) wrapper.setAttribute("expanded", "");

		// Header — editor-style model-turn-header
		const header = new Block();
		header.className = "model-turn-header turn-header";
		const expandIcon = new Icon("chevron_right");
		expandIcon.className = "expand-icon";
		header.addEventListener("click", () => {
			if (wrapper.hasAttribute("expanded")) {
				wrapper.removeAttribute("expanded");
			} else {
				wrapper.setAttribute("expanded", "");
			}
		});

		const summary = new Inline();
		summary.className = "model-turn-summary turn-summary";
		summary.innerHTML = this._buildTurnSummary(turn.header);

		// Token count (colored tag matching editor)
		const tokensInline = new Inline();
		tokensInline.className = "turn-tokens-container";
		if (turn.header.tokens) {
			const t = turn.header.tokens;
			const cls = t >= 3000 ? "tag-red" : t >= 2000 ? "tag-orange" : t >= 1000 ? "tag-yellow" : "tag-blue";
			tokensInline.innerHTML = `<span class="token-count-tag ${cls}" title="Tokens: ${t}">${t}</span>`;
			tokensInline.classList.add("visible");
		}

		header.append(expandIcon, summary, tokensInline);

		// Body — editor-style model-turn-content
		const body = new Block();
		body.className = "model-turn-content turn-body";

		// Thought block (if present)
		const thought = turn.header.thought || this._extractThought(turn.header.content || "").thought;
		if (thought) {
			const thoughtBlock = this._createThoughtBlock(thought, false);
			body.append(thoughtBlock);
		}

		// Main text
		const textEl = new Block();
		textEl.className = "message-text";
		const cleanText = this._cleanContent(turn.header.content || "");
		if (cleanText) {
			textEl.innerHTML = md.render(cleanText);
		}
		body.append(textEl);

		// Tool call cards â "invoked" while streaming, "success" when done
		const toolCalls = turn.header.toolCalls;
		if (toolCalls && toolCalls.length > 0) {
			const cardsContainer = document.createElement("div");
			cardsContainer.className = "tool-cards";
			const cardStatus = isLast ? "invoked" : "success";
			for (const tc of toolCalls) {
				const tcName = (tc.functionCall || tc.function || tc).name || tc.name || "";
				if (tcName === "create_implementation_plan") {
					cardsContainer.append(this._createPlanCard(tc, turn.header, isLast));
				} else {
					cardsContainer.append(this._createToolCard(tc, cardStatus));
				}
			}
			body.append(cardsContainer);
		}

		// Render child tool responses and command outputs
		for (const child of turn.children) {
			body.append(this._createToolChildEl(child));
		}

		wrapper.append(header, body);
		return wrapper;
	}

	_buildTurnSummary(msg) {
		const toolCalls = msg.toolCalls;
		if (!toolCalls || toolCalls.length === 0) {
			// No tools — show a snippet of the text
			const text = (msg.content || "").replace(/<[^>]*>/g, "").trim();
			const snippet = text.length > 60 ? text.substring(0, 60) + "…" : text;
			return this._esc(snippet) || "…";
		}

		// Thought duration prefix (matching editor)
		let prefix = "";
		if (msg.thoughtDurationMs !== undefined) {
			prefix = `${(msg.thoughtDurationMs / 1000).toFixed(1)}s: `;
		}

		// Build chips for each tool call (editor format: chip + detail outside)
		let chips = "";
		for (const tc of toolCalls) {
			const callObj = tc.functionCall || tc.function || tc;
			const name = callObj.name || tc.name || "tool";
			let args = callObj.args || callObj.arguments || tc.arguments || tc.args || {};
			if (typeof args === "string") {
				try { args = JSON.parse(args) || {}; } catch (_) { args = {}; }
			}
			const status = tc.status || "";
			const statusClass = status === "failed" ? "failed" : status === "success" ? "success" : "pending";
			const detail = this._getToolDetail(name, args);
			const detailHtml = detail ? ` <span style="opacity:0.85;">${this._esc(detail)}</span>` : "";
			chips += `<code class="turn-tool-chip ${statusClass}">${this._esc(name)}</code>${detailHtml}`;
		}
		return prefix + chips;
	}

	_getToolDetail(toolName, args) {
		if (!args) return "";
		const filePath = args.path || args.filePath || args.filepath || args.file || args.targetPath || args.target_file || args.target || args.source;
		switch (toolName) {
			case "search_files": {
				const q = args.query || "";
				const shortQ = q.length > 25 ? q.substring(0, 25) + "..." : q;
				const dir = filePath ? filePath.split("/").filter(Boolean).pop() : "";
				if (shortQ && dir) return `"${shortQ}" (${dir})`;
				if (shortQ) return `"${shortQ}"`;
				return dir ? `(${dir})` : "";
			}
			case "read_file": {
				if (!filePath) return "";
				const shortFile = filePath.split("/").pop() || filePath;
				const start = parseInt(args.startLine ?? args.startline ?? args.start_line ?? args.start ?? args.offset ?? args.fromLine, 10);
				const count = parseInt(args.lineCount ?? args.linecount ?? args.line_count ?? args.count ?? args.limit ?? args.lines ?? args.numLines, 10);
				const end = parseInt(args.endLine ?? args.endline ?? args.end_line ?? args.end ?? args.toLine, 10);
				let details = shortFile;
				if (!isNaN(start) && !isNaN(end)) {
					details += ` #L${start}-${end}`;
				} else if (!isNaN(start) && !isNaN(count)) {
					const calculatedEnd = start + count - 1;
					details += calculatedEnd > start ? ` #L${start}-${calculatedEnd}` : ` #L${start}`;
				} else if (!isNaN(start)) {
					details += ` #L${start}`;
				} else if (!isNaN(count) && count > 0) {
					details += ` #L1-${count}`;
				}
				return details;
			}
			case "read_file_outline":
			case "edit_file":
			case "create_file":
			case "find_file":
				return filePath ? filePath.split("/").pop() : "";
			case "run_command":
				return args.command ? (args.command.length > 30 ? args.command.substring(0, 30) + "…" : args.command) : "";
			case "research":
				return args.query ? (args.query.length > 30 ? args.query.substring(0, 30) + "…" : args.query) : "";
			case "web_fetch":
				return args.url ? args.url.replace(/^https?:\/\//, "").substring(0, 30) : "";
			default:
				return filePath ? filePath.split("/").filter(Boolean).pop() : "";
		}
	}

	_createToolChildEl(msg) {
		// agent_command_output → special card
		if (msg.type === "agent_command_output") {
			return this._createCommandCard(msg);
		}

		// agent_command_approval → yellow approval card (only when pending)
		if (msg.type === "agent_command_approval") {
			if (msg.status !== "pending") return null; // actioned → output card shows result
			return this._createApprovalCard(msg);
		}

		// tool_response → hidden unless edit_file/create_file validation
		if (msg.type === "tool_response") {
			const content = msg.content || "";
			// Check if any section is an edit_file or create_file response
			const sections = content.split(/\n\n---\n\n/);
			const visibleSections = sections.filter(s => {
				const m = s.match(/^\[Tool Response: ([^\]]+)\]/);
				return m && (m[1] === "edit_file" || m[1] === "create_file");
			});
			if (visibleSections.length === 0) return null;

			const el = document.createElement("div");
			el.className = "tool-response visible";
			for (const section of visibleSections) {
				const m = section.match(/^\[Tool Response: ([^\]]+)\]\s*\n\s*/);
				const toolName = m ? m[1] : "tool";
				const resultText = m ? section.substring(m[0].length).trim() : section.trim();
				const sectionEl = document.createElement("div");
				sectionEl.className = "tool-response-section";
				const label = document.createElement("div");
				label.className = "tool-response-label";
				label.textContent = toolName;
				const pre = document.createElement("pre");
				pre.className = "tool-response-text";
				pre.textContent = resultText.length > 500 ? resultText.substring(0, 500) + "…" : resultText;
				sectionEl.append(label, pre);
				el.append(sectionEl);
			}
			return el;
		}

		// Fallback: hidden
		return null;
	}

	_createCommandCard(msg) {
		const card = document.createElement("div");
		card.className = "cmd-card";

		const details = document.createElement("details");
		details.open = msg.status === "running";

		const summary = document.createElement("summary");
		const icon = document.createElement("span");
		icon.className = "material-icons cmd-card-icon";
		icon.textContent = "terminal";
		const cmdCode = document.createElement("code");
		cmdCode.textContent = "$ " + (msg.command || "");
		const statusSpan = document.createElement("span");
		statusSpan.className = "cmd-card-status" + (msg.status === "failed" ? " failed" : msg.status === "completed" ? " completed" : "");
		statusSpan.textContent = msg.status === "running" ? "Running..." : msg.status === "completed" ? "Completed" : msg.status === "failed" ? "Failed" : "";
		summary.append(icon, cmdCode, statusSpan);

		// Output
		const pre = document.createElement("pre");
		pre.className = "cmd-card-output";
		const code = document.createElement("code");
		code.textContent = msg.output || msg.content || "(Waiting for output...)";
		pre.append(code);

		details.append(summary, pre);
		card.append(details);
		return card;
	}

	_createApprovalCard(msg) {
		const card = document.createElement("div");
		card.className = "approval-card" + (msg.status !== "pending" ? " answered" : "");

		const label = document.createElement("div");
		label.className = "approval-card-label";
		label.textContent = "Terminal command approval";

		const cmdBox = document.createElement("div");
		cmdBox.className = "approval-card-cmd";
		cmdBox.textContent = "$ " + (msg.command || "");
		card.append(label, cmdBox);

		if (msg.status === "pending") {
			const actions = document.createElement("div");
			actions.className = "approval-card-actions";

			const denyBtn = document.createElement("button");
			denyBtn.className = "approval-card-btn deny";
			denyBtn.textContent = "Deny";
			denyBtn.onclick = () => {
				actions.remove();
				card.classList.add("answered");
				const status = document.createElement("div");
				status.className = "approval-card-status rejected";
				status.textContent = "Rejected";
				card.append(status);
				this._send({ type: "respond_approval", sessionId: this.activeSessionId, queryId: msg.id, decision: "deny" });
			};

			const okBtn = document.createElement("button");
			okBtn.className = "approval-card-btn ok";
			okBtn.textContent = "Ok";
			okBtn.onclick = () => {
				actions.remove();
				card.classList.add("answered");
				const status = document.createElement("div");
				status.className = "approval-card-status approved";
				status.textContent = "Approved";
				card.append(status);
				this._send({ type: "respond_approval", sessionId: this.activeSessionId, queryId: msg.id, decision: "approve" });
			};

			actions.append(denyBtn, okBtn);
			card.append(actions);
		} else {
			const status = document.createElement("div");
			status.className = "approval-card-status " + (msg.status === "approved" ? "approved" : "rejected");
			status.textContent = msg.status === "approved" ? "Approved" : "Rejected";
			card.append(status);
		}

		return card;
	}

	_esc(s) {
		const d = document.createElement("div");
		d.textContent = s || "";
		return d.innerHTML;
	}

	_createMessageEl(role, content, updateData) {
		// Support both signatures: (role, content, updateData) and (msg)
		if (typeof role === "object" && role !== null) {
			// Terminal command approval → yellow approval card (system role, no content field)
			if (role.type === "agent_command_approval") {
				return this._createApprovalCard(role);
			}
			content = role.content;
			updateData = { toolCalls: role.toolCalls };
			role = role.role;
		}

		const wrapper = document.createElement("div");
		wrapper.className = `message ${role}`;

		const contentEl = document.createElement("div");
		contentEl.className = "message-content";

		// Render content based on role
		if (role === "assistant") {
			this._renderAssistantContent(contentEl, content, updateData);
		} else if (role === "tool") {
			const pre = document.createElement("div");
			pre.className = "message-text tool-output";
			pre.textContent = content || "";
			contentEl.append(pre);
		} else if (role === "error") {
			const errEl = document.createElement("div");
			errEl.className = "message-text error-message";
			errEl.textContent = content || "";
			contentEl.append(errEl);
		} else {
			contentEl.textContent = content || "";
		}

		wrapper.append(contentEl);
		return wrapper;
	}

	_cleanContent(text) {
		if (!text) return "";
		let c = text;
		// Strip thought blocks
		c = c.replace(/<thought>[\s\S]*?<\/thought>/gi, '');
		c = c.replace(/<\|channel>thought\n[\s\S]*?(?:<\|channel\>|$)/gi, '');
		// Strip plan / task / complete_task blocks
		c = c.replace(/<implementation_plan>[\s\S]*?<\/implementation_plan>/gi, '');
		c = c.replace(/<task_list>[\s\S]*?<\/task_list>/gi, '');
		c = c.replace(/<complete_task>[\s\S]*?<\/complete_task>/gi, '');
		// Strip tool call blocks
		c = c.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '');
		// Strip any stray closing tags
		c = c.replace(/<\/tool_call>/gi, '');
		return c.trim();
	}

	_extractThought(text) {
		if (!text) return { thought: "", body: "" };
		let thought = "";
		let body = text;

		// Check if content begins with a thought block
		const openMatch = body.match(/^(?:\s*<(?:thought|think|thinking)>|\s*<\|channel>thought\n)/i);
		if (openMatch) {
			const openTag = openMatch[0];
			const contentStart = openMatch.index + openTag.length;
			const closeMatch = body.match(/<\/(?:thought|think|thinking)>|<\|channel>/i);
			if (closeMatch) {
				thought = body.substring(contentStart, closeMatch.index).trim();
				body = body.substring(closeMatch.index + closeMatch[0].length).trim();
			} else {
				// Unclosed — actively streaming
				thought = body.substring(contentStart).trim();
				body = "";
			}
		} else {
			// Thought tags inside body
			const m = body.match(/<(?:thought|think|thinking)>([\s\S]*?)<\/(?:thought|think|thinking)>/i);
			if (m) {
				thought = m[1].trim();
				body = body.replace(/<(?:thought|think|thinking)>[\s\S]*?<\/(?:thought|think|thinking)>/gi, '').trim();
			}
			const m2 = body.match(/<\|channel>thought\n([\s\S]*?)(?:<\|channel\>|$)/i);
			if (m2 && !thought) {
				thought = m2[1].trim();
				body = body.replace(/<\|channel>thought\n[\s\S]*?(?:<\|channel\>|$)/gi, '').trim();
			}
		}
		return { thought, body };
	}

	_createThoughtBlock(thoughtText, isStreaming) {
		const block = new Block();
		block.className = "thought-block";

		const header = new Block();
		header.className = "thought-header";
		const icon = new Icon("chevron_right");
		const label = new Inline();
		label.className = "thought-label";
		label.textContent = isStreaming ? "Thinking..." : "Thought Process";
		header.append(icon, label);

		const content = new Block();
		content.className = "thought-content";
		const seg = document.createElement("div");
		seg.className = "thought-segment";
		seg.innerHTML = md.render(thoughtText);
		content.append(seg);

		header.addEventListener("click", (e) => {
			e.stopPropagation();
			block.toggleAttribute("expanded");
			// icon.textContent = block.hasAttribute("expanded") ? "chevron_right" : "expand_more";
		});

		block.append(header, content);
		return block;
	}

	_renderToolCards(el, toolCalls) {
		if (!toolCalls || toolCalls.length === 0) return;
		const contentEl = el.querySelector(".model-turn-content");
		if (!contentEl) return;

		// Find or create the tool-cards container (before .message-text)
		let cardsContainer = contentEl.querySelector(".tool-cards");
		if (!cardsContainer) {
			cardsContainer = document.createElement("div");
			cardsContainer.className = "tool-cards";
			// Insert AFTER the text so cards always render below the message
			// body (matches the post-render order in _createTurnEl).
			const textContainer = contentEl.querySelector(".message-text");
			if (textContainer) contentEl.insertBefore(cardsContainer, textContainer.nextSibling);
			else contentEl.append(cardsContainer);
		}

		// Render or update tool cards in situ
		for (const tc of toolCalls) {
			const tcId = tc.id || (tc.functionCall?.name + JSON.stringify(tc.functionCall?.args || tc.args || {}));
			const existingCard = this._renderedToolCallIds.get(tcId);
			if (existingCard) {
				// Update args summary in place (args may have grown during streaming)
				const { name, args } = this._normalizeToolArgs(tc);
				const summary = this._getToolArgsSummary(name, args);
				const argsEl = existingCard.querySelector(".tool-card-args");
				if (argsEl) argsEl.textContent = summary;
			} else {
				const card = this._createToolCard(tc, "invoked");
				this._renderedToolCallIds.set(tcId, card);
				cardsContainer.append(card);
			}
		}
	}

	// Extract the args object from a tool call, handling the case where the
	// args are encoded as a JSON string (some providers serialize them).
	_normalizeToolArgs(tc) {
		const callObj = tc.functionCall || tc.function || tc;
		let args = callObj.args || callObj.arguments || tc.arguments || tc.args || {};
		if (typeof args === "string") {
			try { args = JSON.parse(args); } catch (e) { args = {}; }
		}
		return { name: callObj.name || tc.name || "tool", args };
	}

	_createPlanCard(tc, message, isLast) {
		const { args } = this._normalizeToolArgs(tc);
		const planMd = args?.plan || "";
		const tasksMd = args?.tasks || "";
		const planStatus = message.planStatus || "pending";

		const card = new Block();
		card.className = `tool-card plan-card status-${planStatus}`;
		card.dataset.toolId = tc.id || "";

		// Header
		const header = new Inline();
		header.className = "plan-card-header";
		const icon = new Icon("map");
		icon.className = "plan-card-icon";
		const label = new Inline("Implementation Plan");
		label.className = "plan-card-label";
		header.append(icon, label);

		// Status badge
		const badge = new Inline();
		badge.className = `plan-card-badge badge-${planStatus}`;
		if (planStatus === "accepted") badge.textContent = "Accepted";
		else if (planStatus === "rejected") badge.textContent = "Rejected";
		else badge.textContent = "Pending";
		header.append(badge);

		// View Plan button (opens artifact panel with full plan + tasks)
		const viewBtn = new Button("View Plan");
		viewBtn.className = "plan-view-btn";
		viewBtn.icon = "open_in_new";
		viewBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			const fullContent = planMd + (tasksMd ? "\n\n" + tasksMd : "");
			const session = this.sessions.find(s => s.id === this.activeSessionId);
			const label = session?.name || "session";
			this._artifactPanel.show();
			this._artifactPanel.render({ path: `implementation_plan.md (${label})`, content: fullContent, type: "markdown" });
		});
		header.append(viewBtn);
		card.append(header);

		// Feedback + action buttons (only when pending)
		if (planStatus === "pending") {
			const feedbackWrap = new Block();
			feedbackWrap.className = "plan-card-feedback";

			const textarea = document.createElement("textarea");
			textarea.className = "plan-feedback-input";
			textarea.placeholder = "Optional feedback or refinement for the agent...";
			feedbackWrap.append(textarea);

			const actions = new Inline();
			actions.className = "plan-card-actions";

			const rejectBtn = new Button("Reject / Refine");
			rejectBtn.className = "plan-reject-btn";
			rejectBtn.icon = "close";
			rejectBtn.addEventListener("click", (e) => {
				e.stopPropagation();
				this._respondPlan(message.id, false, textarea.value.trim());
			});

			const acceptBtn = new Button("Accept Plan");
			acceptBtn.className = "plan-accept-btn";
			acceptBtn.icon = "check";
			acceptBtn.addEventListener("click", (e) => {
				e.stopPropagation();
				this._respondPlan(message.id, true, textarea.value.trim());
			});

			actions.append(rejectBtn, acceptBtn);
			feedbackWrap.append(actions);
			card.append(feedbackWrap);
		}

		return card;
	}

	async _respondPlan(messageId, accepted, comment) {
		if (!this.activeSessionId) return;
		this._send({
			type: "respond_plan",
			sessionId: this.activeSessionId,
			messageId,
			accepted,
			comment,
		});
		// Optimistically update local state so the card reflects the new status
		const msgs = this.messages.get(this.activeSessionId);
		if (msgs) {
			const msg = msgs.find(m => m.id === messageId);
			if (msg) {
				msg.planStatus = accepted ? "accepted" : "rejected";
				this._renderMessages(this.activeSessionId);
			}
		}
	}

	_createToolCard(tc, status) {
		const { name, args } = this._normalizeToolArgs(tc);

		const card = document.createElement("div");
		card.className = `tool-card status-${status}`;
		card.dataset.toolId = tc.id || "";

		// Icon
		const icon = new Icon(this._getToolIcon(name));
		icon.className = "tool-card-icon";

		// Name + args summary
		const body = document.createElement("div");
		body.className = "tool-card-body";
		const nameEl = document.createElement("code");
		nameEl.className = "tool-card-name";
		nameEl.textContent = name;
		body.append(nameEl);

		const summary = this._getToolArgsSummary(name, args);
		if (summary) {
			const argsEl = document.createElement("span");
			argsEl.className = "tool-card-args";
			argsEl.textContent = summary;
			body.append(argsEl);
		}

		// Status badge
		const badge = document.createElement("span");
		badge.className = "tool-card-badge";
		badge.textContent = status === "invoked" ? "INVOKED" : status.toUpperCase();

		card.append(icon, body, badge);

		// Preview button for file-producing tools.
		const filePath = args?.path || args?.filePath || args?.filepath || args?.file || args?.targetPath || args?.target_file;
		if (filePath && ["read_file", "create_file", "edit_file", "write_file", "find_file", "read_file_outline"].includes(name)) {
			const previewBtn = new Button("");
			previewBtn.icon = "visibility";
			previewBtn.className = "tool-card-preview";
			previewBtn.title = "Preview artifact";
			previewBtn.addEventListener("click", (e) => {
				e.stopPropagation();
				this.openArtifact(filePath);
			});
			card.append(previewBtn);
		}

		return card;
	}

	_getToolIcon(name) {
		const map = {
			read_file: "description",
			write_file: "drive_file_rename_outline",
			create_file: "note_add",
			edit_file: "edit",
			search_files: "find_in_page",
			search_in_file: "find_in_page",
			find_file: "folder_open",
			list_files: "folder",
			run_command: "terminal",
			terminal: "terminal",
			research: "public",
			web_fetch: "language",
			search_web: "public",
			ask_user: "help_outline",
			ask_clarification: "help_outline",
			complete_task: "task_alt",
			plan: "map",
			todo: "checklist",
			commit: "commit",
			apply_patch: "healing",
			diff: "compare",
		};
		return map[name] || "build";
	}

	_getToolArgsSummary(name, args) {
		if (!args) return "";
		switch (name) {
			case "read_file":
			case "write_file":
			case "create_file":
			case "edit_file":
			case "find_file":
			case "list_files":
				return args.path || args.file || "";
			case "search_files":
			case "search_in_file":
				return args.query ? `\"${args.query}\"` : "";
			case "run_command":
			case "terminal":
				return args.command || "";
			case "research":
			case "search_web":
				return args.query || "";
			case "web_fetch":
				return args.url || "";
			case "ask_user":
			case "ask_clarification":
				return args.question || args.prompt || "";
			default:
				// Generic: show first arg value
				const first = Object.values(args).find(v => typeof v === "string" && v.length > 0);
				return first ? (first.length > 50 ? first.slice(0, 47) + "..." : first) : "";
		}
	}

	_renderAssistantContent(contentEl, text, updateData) {
		contentEl.innerHTML = "";

		// Thinking indicator (no text yet)
		if (updateData && updateData.isThinking && !text) {
			const thinking = document.createElement("div");
			thinking.className = "thinking-indicator";
			thinking.innerHTML = '<span class="dot"></span><span class="dot"></span><span class="dot"></span><span>Thinking…</span>';
			contentEl.append(thinking);
			return;
		}

		// Thought block
		const { thought } = this._extractThought(text || "");
		if (thought) {
			const thoughtBlock = this._createThoughtBlock(thought, false);
			contentEl.append(thoughtBlock);
		}

		// Main text (markdown)
		if (text) {
			const cleanText = this._cleanContent(text);
			if (cleanText) {
				const textEl = new Block();
				textEl.className = "message-text";
				textEl.innerHTML = md.render(cleanText);
				contentEl.append(textEl);
			}
		}
	}

	_updateMessageContent(el, text, updateData) {
		// Update the turn header (tool chips) — only if toolCalls count changed
		const toolCalls = updateData.toolCalls;
		const toolCount = toolCalls ? toolCalls.length : 0;
		if (toolCount !== this._lastToolCallCount) {
			this._lastToolCallCount = toolCount;
			const summary = el.querySelector(".model-turn-header .turn-summary");
			if (summary) {
				summary.innerHTML = this._buildTurnSummary({ content: text, toolCalls });
			}
		}
		// Always refresh tool cards — args (e.g. read_file path) grow token-by-token
		// while the call count stays constant, so the in-place update in
		// _renderToolCards must run on every update, not just when count changes.
		if (toolCount > 0) {
			this._renderToolCards(el, toolCalls);
		}

		// Segmented text rendering — only re-render the active (last) paragraph
		const contentEl = el.querySelector(".model-turn-content");
		if (!contentEl) return;

		// Handle thought block during streaming — use updateData.thought directly
		const thought = updateData.thought || this._extractThought(text || "").thought;
		if (thought) {
			const isThinking = updateData.isThinking;
			let thoughtBlock = contentEl.querySelector(".thought-block");
			if (!thoughtBlock) {
				thoughtBlock = this._createThoughtBlock(thought, true);
				if (isThinking) thoughtBlock.setAttribute("expanded", "");
				const textContainer = contentEl.querySelector(".message-text");
				if (textContainer) contentEl.insertBefore(thoughtBlock, textContainer);
				else contentEl.append(thoughtBlock);
			} else {
				const seg = thoughtBlock.querySelector(".thought-segment");
				if (seg) seg.innerHTML = md.render(thought);
				const label = thoughtBlock.querySelector(".thought-label");
				if (label) label.textContent = isThinking ? "Thinking..." : "Thought Process";
				// Keep the block open while actively thinking, collapse once done
				if (isThinking) thoughtBlock.setAttribute("expanded", "");
				else thoughtBlock.removeAttribute("expanded");
			}
		}

		const cleanText = this._cleanContent(text);
		if (cleanText.length <= this._renderedLength) return;

		// Ensure .message-text container exists
		let textContainer = contentEl.querySelector(".message-text");
		if (!textContainer) {
			textContainer = new Block();
			textContainer.className = "message-text";
			// Insert before any existing cards so text stays above cards
			const cardsContainer = contentEl.querySelector(".tool-cards");
			if (cardsContainer) contentEl.insertBefore(textContainer, cardsContainer);
			else contentEl.append(textContainer);
		}

		// Split into paragraphs (blocks separated by \n\n)
		const blocks = cleanText.split("\n\n");
		let settledHtml = "";
		let activeHtml = "";

		if (blocks.length === 1) {
			activeHtml = md.render(blocks[0]);
		} else {
			const settledText = blocks.slice(0, -1).join("\n\n");
			const activeText = blocks[blocks.length - 1];

			if (settledText !== this._settledText) {
				settledHtml = md.render(settledText);
				this._settledText = settledText;
			}
			activeHtml = md.render(activeText);
		}

		// Update DOM: settled + active
		let settledEl = textContainer.querySelector(".msg-settled");
		let activeEl = textContainer.querySelector(".msg-active");

		if (settledHtml !== "") {
			if (!settledEl) {
				settledEl = document.createElement("div");
				settledEl.className = "msg-settled";
				textContainer.prepend(settledEl);
			}
			settledEl.innerHTML = settledHtml;
		}

		if (!activeEl) {
			activeEl = document.createElement("div");
			activeEl.className = "msg-active";
			textContainer.append(activeEl);
		}
		activeEl.innerHTML = activeHtml;

		this._renderedLength = cleanText.length;
	}

	// --- UI: Input ---

	_sendPrompt() {
		const text = this.elPromptInput.value.trim();
		if (!text || !this.activeSessionId) return;

		this._setInputEnabled(false);
		this._setStopVisible(true);
		this._setAvatarState("thinking");

		// Always re-enable auto-scroll on submit so the live turn stays in view
		this._setAutoScroll(true);

		// Add user message locally
		const userMsg = this._createMessageEl("user", text);
		this.elChatMessages.append(userMsg);
		this._scrollToBottom();

		// Store locally
		const msgs = this.messages.get(this.activeSessionId) || [];
		msgs.push({ id: `local-${Date.now()}`, role: "user", content: text, createdAt: new Date().toISOString() });
		this.messages.set(this.activeSessionId, msgs);

		// Send to server
		this._send({
			type: "send_prompt",
			sessionId: this.activeSessionId,
			text,
			images: []
		});

		this.elPromptInput.value = "";
		this._autoResize();
		this.elPromptInput.focus();
	}

	_stop() {
		if (!this.activeSessionId) return;
		this._send({ type: "stop", sessionId: this.activeSessionId });
	}

	_setInputEnabled(enabled) {
		this.elPromptInput.disabled = !enabled;
		this.elBtnSend.disabled = !enabled;
	}

	// The stop button is available whenever a stream is active, regardless of
	// whether the remote or the primary initiated the prompt.
	_setStopVisible(visible) {
		this.elBtnStop.classList.toggle("hidden", !visible);
	}

	_setAvatarState(state) {
		if (!this.elAvatar) return;
		this.elAvatar.classList.remove("is-thinking", "is-streaming");
		if (state === "thinking" || state === "streaming") {
			this.elAvatar.classList.add(`is-${state}`);
		}
	}

	// --- UI: Status & Layout ---

	_setStatus(status) {
		this.elStatus.className = `status-dot ${status}`;
		this.elStatus.title = status.charAt(0).toUpperCase() + status.slice(1);
	}

	_updateNoPrimaryWarning() {
		let warning = document.getElementById("no-primary-warning");
		if (this.primaryCount === 0) {
			if (!warning) {
				warning = document.createElement("div");
				warning.id = "no-primary-warning";
				warning.className = "no-primary-warning";
				warning.innerHTML = '<span class="material-icons">warning</span><span>No Cadence window connected. Open Cadence on your main machine to enable remote control.</span>';
				document.getElementById("remote-main").prepend(warning);
			}
		} else if (warning) {
			warning.remove();
		}
	}

	_collapseAllButLast() {
		const turns = this.elChatMessages.querySelectorAll(".turn");
		for (const t of turns) t.removeAttribute("expanded");
		if (turns.length > 0) turns[turns.length - 1].setAttribute("expanded", "");
	}

	_setAutoScroll(enabled) {
		if (this.autoScroll === enabled) {
			this._updateScrollFab();
			return;
		}
		this.autoScroll = enabled;
		if (enabled) {
			// Collapse all but the latest turn so the live turn is the only one open
			this._collapseAllButLast();
			this._scrollToBottom();
		}
		this._updateScrollFab();
	}

	_scrollToBottom() {
		if (!this.autoScroll) return;
		this.elChatMessages.scrollTop = this.elChatMessages.scrollHeight;
		this._updateScrollFab();
	}

	_updateScrollFab() {
		const el = this.elChatMessages;
		const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
		this.elScrollFab.classList.toggle("hidden", atBottom);
	}

	_autoResize() {
		const ta = this.elPromptInput;
		ta.style.height = "auto";
		ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
	}

	_formatDate(dateStr) {
		if (!dateStr) return "";
		const d = new Date(dateStr);
		const now = new Date();
		const diffMs = now - d;
		if (diffMs < 60000) return "just now";
		if (diffMs < 3600000) return `${Math.floor(diffMs / 60000)}m ago`;
		if (diffMs < 86400000) return `${Math.floor(diffMs / 3600000)}h ago`;
		return d.toLocaleDateString();
	}

	// --- Events ---

	_bindEvents() {
		this.elBtnSend.addEventListener("click", () => this._sendPrompt());
		this.elBtnStop.addEventListener("click", () => this._stop());
		this.elBtnSessions.addEventListener("click", () => {
			if (this.elSessionsPanel.classList.contains("open")) {
				this._closeSessionsPanel();
			} else {
				this._openSessionsPanel();
			}
			this._requestSessions();
		});

		this.elPromptInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && e.ctrlKey) {
				e.preventDefault();
				this._sendPrompt();
			}
			// Plain Enter inserts a newline (default textarea behavior)
		});

		this.elPromptInput.addEventListener("input", () => this._autoResize());

		this.elChatMessages.addEventListener("scroll", () => {
			const el = this.elChatMessages;
			const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
			// Re-enable auto-scroll when the user is at the bottom (max scroll
			// position) and trying to scroll further down; disable when reading up.
			this._setAutoScroll(atBottom);
		});
	}
}

// Initialize
const remoteClient = new RemoteClient();
remoteClient.init();
