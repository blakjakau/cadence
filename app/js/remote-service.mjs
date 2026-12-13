// app/js/remote-service.mjs
// Connects the primary Cadence window to the remote WS relay.
// Handles commands from remote clients and relays AI streaming back.

import workspaceClient from "./workspace-client.mjs";
import agentTools from "./agent/agent-tools.mjs";
import { Agent } from "./agent/agent.mjs";
import AIConnections from "./ai-connections.mjs";

const REMOTE_WS_PATH = "/ws/remote";
const STREAM_THROTTLE_MS = 100; // 10 updates/sec max

class RemoteService {
	constructor() {
		this.ws = null;
		this.instanceId = crypto.randomUUID();
		this.connected = false;
		this.reconnectAttempts = 0;
		this.maxReconnectAttempts = 10;
		this._streamState = new Map(); // sessionId → { lastSent, pendingData, timer }
		this._aiManager = null;
	}

	init(aiManager) {
		this._aiManager = aiManager;
		this._setupStreamRelay();
		this._setupTabWatch();
		this._setupSettingsRelay();
		this._setupAppConfigRelay();
		this._connect();
	}

	/**
	 * Relays workspace app-config changes (remote access settings) to all
	 * remote clients. Listens for the "app-config-changed" event dispatched
	 * by the primary UI when workspace settings are saved.
	 */
	_setupAppConfigRelay() {
		document.addEventListener("app-config-changed", (e) => {
			const detail = e.detail || {};
			this._send({
				type: "app_config_update",
				allowedOrigins: detail.allowedOrigins || [],
				enableRemoteClient: detail.enableRemoteClient !== false,
				enableSessionSettings: detail.enableSessionSettings !== false,
				allowRemotePrompts: detail.allowRemotePrompts !== false
			});
		});
	}

	/**
	 * Fetches the current remote access config from the workspace app config
	 * and returns it as a plain object.
	 */
	async _getRemoteConfig() {
		try {
			const config = await workspaceClient.getAppConfig();
			return {
				allowedOrigins: config.allowedOrigins || [],
				enableRemoteClient: config.enableRemoteClient !== false,
				enableSessionSettings: config.enableSessionSettings !== false,
				allowRemotePrompts: config.allowRemotePrompts !== false
			};
		} catch (e) {
			console.warn("[RemoteService] Failed to fetch remote config:", e);
			return {
				allowedOrigins: [],
				enableRemoteClient: true,
				enableSessionSettings: true,
				allowRemotePrompts: true
			};
		}
	}

	/**
	 * Relays session settings changes from the primary UI to all remote clients.
	 * Listens for the "session-settings-changed" event dispatched by
	 * SessionArtifactsPanel when a user toggles a setting in the primary window.
	 */
	_setupSettingsRelay() {
		document.addEventListener("session-settings-changed", (e) => {
			const session = e.detail?.session;
			if (!session) return;
			this._send({
				type: "session_settings_response",
				sessionId: session.id,
				session,
				connections: this._getConnectionsList()
			});
		});
	}

	_setupTabWatch() {
		const am = this._aiManager;
		if (!am || !am.sessionTabBar) return;

		// Push updated session list to remote clients whenever tabs change
		am.sessionTabBar.on("tabs-updated", () => {
			this._pushSessionUpdate();
		});

		// Also watch for session deletions from the history panel (no tab involved)
		if (am.panel) {
			am.panel.addEventListener("context-update", (e) => {
				if (e.detail?.type === "session_deleted") {
					this._pushSessionUpdate();
				}
			});
		}
	}

	_getConnectionsList() {
		try {
			return AIConnections.getConnections().map(c => ({ id: c.id, name: c.name }));
		} catch {
			return [];
		}
	}

	async _pushSessionUpdate() {
		try {
			const am = this._aiManager;
			const sessions = await workspaceClient.getSessions();
			const list = sessions.map(s => ({
				id: s.id,
				name: s.name || "Untitled",
				createdAt: s.createdAt,
				lastModified: s.lastModified,
				agentMode: s.agentMode || false,
				planningMode: s.planningMode ?? true,
				forgivenessMode: s.forgivenessMode ?? false,
				openEditsForReview: s.openEditsForReview ?? false,
				allowRunCommand: s.allowRunCommand ?? true,
				sandboxCommands: s.sandboxCommands ?? true,
				allowSubAgents: s.allowSubAgents ?? true,
				thinkingLevel: s.thinkingLevel || "auto",
				connectionId: s.connectionId || ""
			}));
			const activeSessionId = am?.sessionTabBar?.activeTab?.config?.id || null;
			const openSessionIds = (am?.sessionTabBar?.tabs || []).map(t => t.config.id).filter(Boolean);
			this._send({ type: "sessions_response", sessions: list, activeSessionId, openSessionIds, connections: this._getConnectionsList() });
		} catch (e) {
			console.warn("[RemoteService] Failed to push session update:", e);
		}
	}

	_connect() {
		if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;

		const protocol = location.protocol === "https:" ? "wss:" : "ws:";
		const url = `${protocol}//${location.host}${REMOTE_WS_PATH}?role=primary&instanceId=${this.instanceId}`;

		this.ws = new WebSocket(url);

		this.ws.onopen = () => {
			this.connected = true;
			this.reconnectAttempts = 0;
			console.log("[RemoteService] Connected as primary");
			this.ws.send(JSON.stringify({ type: "connect", role: "primary", instanceId: this.instanceId }));
		};

		this.ws.onmessage = (event) => {
			try {
				const msg = JSON.parse(event.data);
				this._handleMessage(msg);
			} catch (e) {
				console.warn("[RemoteService] Failed to parse message:", e);
			}
		};

		this.ws.onclose = () => {
			this.connected = false;
			console.log("[RemoteService] Disconnected");
			this._scheduleReconnect();
		};

		this.ws.onerror = (err) => {
			console.warn("[RemoteService] WS error:", err);
		};
	}

	_scheduleReconnect() {
		if (this.reconnectAttempts >= this.maxReconnectAttempts) {
			console.warn("[RemoteService] Max reconnect attempts reached");
			return;
		}
		this.reconnectAttempts++;
		const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), 30000);
		setTimeout(() => this._connect(), delay);
	}

	_send(data) {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(data));
		}
	}

	_handleMessage(msg) {
		switch (msg.type) {
			case "cmd_send_prompt":
				this._handleSendPrompt(msg);
				break;
			case "cmd_stop":
				this._handleStop(msg);
				break;
			case "cmd_open_session":
				this._handleOpenSession(msg);
				break;
			case "cmd_list_sessions":
				this._handleListSessions();
				break;
			case "cmd_get_session":
				this._handleGetSession(msg);
				break;
			case "cmd_respond_approval":
				this._handleRespondApproval(msg);
				break;
			case "cmd_create_session":
				this._handleCreateSession();
				break;
			case "cmd_set_session_settings":
				this._handleSetSessionSettings(msg);
				break;
			case "cmd_get_artifact":
				this._handleGetArtifact(msg);
				break;
			case "cmd_get_app_config":
				this._handleGetAppConfig();
				break;
			case "cmd_respond_plan":
				this._handleRespondPlan(msg);
				break;
			case "cmd_archive_session":
				this._handleArchiveSession(msg);
				break;
			default:
				console.warn("[RemoteService] Unknown command:", msg.type);
		}
	}

	async _handleSetSessionSettings(msg) {
		const { sessionId, flags } = msg;
		if (!sessionId || !flags) return;
		try {
			const session = await workspaceClient.getSession(sessionId);
			if (!session) {
				this._send({ type: "error", sessionId, message: "Session not found" });
				return;
			}
			// Merge the provided flags onto the session.
			for (const key of Object.keys(flags)) {
				session[key] = flags[key];
			}
			await workspaceClient.setSession(sessionId, session);
			// Refresh the primary UI settings panel if open. Pass notify: false
			// so the panel does NOT dispatch "session-settings-changed" (which
			// the relay listener would turn into a duplicate response). We send
			// the single authoritative response directly here.
			document.querySelectorAll(".plan-tasks-view").forEach(view => {
				if (typeof view.update === "function") view.update(session, { notify: false });
			});
			// If the changed session is the active one, update the in-memory
			// activeSession object AND refresh the primary's dropdowns.
			const am = this._aiManager;
			if (am && am.activeSession && am.activeSession.id === sessionId) {
				Object.assign(am.activeSession, flags);
				am._updateAIInfoDisplay();
			}
			this._send({ type: "session_settings_response", sessionId, session, connections: this._getConnectionsList() });
		} catch (e) {
			console.error("[RemoteService] set_session_settings failed:", e);
			this._send({ type: "error", sessionId, message: "Failed to set session settings" });
		}
	}

	async _handleGetArtifact(msg) {
		const { path } = msg;
		if (!path) return;
		try {
			const resp = await fetch(`/files?path=${encodeURIComponent(path)}`);
			if (!resp.ok) {
				this._send({ type: "error", path, message: `Failed to read artifact (${resp.status})` });
				return;
			}
			const json = await resp.json();
			const data = json.data;
			if (typeof data !== "string") {
				this._send({ type: "error", path, message: "Artifact is not a readable file" });
				return;
			}
			const artifactType = this._artifactType(path);
			// Images are passed through as raw base64 (the panel builds a data URI);
			// everything else is decoded to text.
			let content = data;
			if (artifactType !== "image") {
				try {
					content = decodeURIComponent(escape(atob(data)));
				} catch (_) {
					content = atob(data);
				}
			}
			this._send({ type: "artifact_response", path, content, artifactType });
		} catch (e) {
			console.error("[RemoteService] get_artifact failed:", e);
			this._send({ type: "error", path, message: "Failed to read artifact" });
		}
	}

	async _handleGetAppConfig() {
		const config = await this._getRemoteConfig();
		this._send({ type: "app_config_response", ...config });
	}

	_artifactType(path) {
		const ext = (path.split(".").pop() || "").toLowerCase();
		const map = {
			js: "code", mjs: "code", cjs: "code", ts: "code", jsx: "code", tsx: "code",
			go: "code", py: "code", rb: "code", rs: "code", java: "code", c: "code",
			cpp: "code", h: "code", cs: "code", php: "code", sh: "code", bash: "code",
			json: "code", yaml: "code", yml: "code", toml: "code", xml: "code",
			sql: "code", css: "code", scss: "code", html: "html", htm: "html",
			md: "markdown", markdown: "markdown",
			png: "image", jpg: "image", jpeg: "image", gif: "image", svg: "image", webp: "image",
		};
		return map[ext] || "code";
	}

	async _handleSendPrompt(msg) {
		const { sessionId, text, images } = msg;
		const am = this._aiManager;
		if (!am) return;

		// Switch to the target session and activate its tab
		await am.switchSession(sessionId);
		await this._activateTab(sessionId);

		// Set prompt text
		am.promptEditor.setValue(text);

		// Set images if provided
		if (images && images.length > 0) {
			am.pendingImages = images;
		}

		// Trigger generate
		am.generate();
	}

	_handleStop(msg) {
		const { sessionId } = msg;
		if (this._aiManager) {
			this._aiManager.stopAgent(sessionId);
		}
	}

	async _handleOpenSession(msg) {
		const { sessionId } = msg;
		if (this._aiManager) {
			await this._aiManager.switchSession(sessionId);
			await this._activateTab(sessionId);
		}
	}

	async _handleCreateSession() {
		if (!this._aiManager) return;
		await this._aiManager.createNewSession();
		// TabBar.add() doesn't dispatch tabs-updated, so push explicitly.
		this._pushSessionUpdate();
	}

	async _handleListSessions() {
		try {
			const am = this._aiManager;
			const sessions = await workspaceClient.getSessions();
			// Return a lightweight list with all settings flags
			const list = sessions.map(s => ({
				id: s.id,
				name: s.name || "Untitled",
				createdAt: s.createdAt,
				lastModified: s.lastModified,
				agentMode: s.agentMode || false,
				planningMode: s.planningMode ?? true,
				forgivenessMode: s.forgivenessMode ?? false,
				openEditsForReview: s.openEditsForReview ?? false,
				allowRunCommand: s.allowRunCommand ?? true,
				sandboxCommands: s.sandboxCommands ?? true,
				allowSubAgents: s.allowSubAgents ?? true,
				thinkingLevel: s.thinkingLevel || "auto",
				connectionId: s.connectionId || ""
			}));
			// Report the currently active session so a newly-connected remote
			// client can auto-resume where the editor left off.
			const activeSessionId = am?.sessionTabBar?.activeTab?.config?.id || null;
			// Report all open session IDs so the remote can group them at the top
			const openSessionIds = (am?.sessionTabBar?.tabs || []).map(t => t.config.id).filter(Boolean);
			this._send({ type: "sessions_response", sessions: list, activeSessionId, openSessionIds, connections: this._getConnectionsList() });
		} catch (e) {
			this._send({ type: "error", message: "Failed to list sessions" });
		}
	}

	async _handleGetSession(msg) {
		const { sessionId } = msg;
		try {
			const session = await workspaceClient.getSession(sessionId);
			if (session) {
				this._send({ type: "session_data_response", sessionId, session });
			} else {
				this._send({ type: "error", sessionId, message: "Session not found" });
			}
		} catch (e) {
			this._send({ type: "error", sessionId, message: "Failed to get session" });
		}
	}

	async _handleRespondApproval(msg) {
		const { sessionId, queryId, decision } = msg;
		const am = this._aiManager;
		if (!am || !queryId || !decision) return;

		try {
			// Prefer the live in-memory session to avoid object-identity conflicts
			// with executeTerminalCommand (which resolves the same live object via
			// _resolveSession). When the agent halted for approval the session was
			// removed from runningSessions, so fall back to activeSession or fetch.
			// Resolution order mirrors _resolveSession in agent-tools.mjs.
			const _rsEntry = am.runningSessions.get(sessionId);
			let session = _rsEntry?.instance?.session
				|| _rsEntry?.session
				|| (sessionId === am.activeSessionId ? am.activeSession : null);

			if (!session) {
				session = await workspaceClient.getSession(sessionId);
			}
			if (!session) return;

			const approvalMsg = session.messages.find(m => m.id === queryId && m.type === "agent_command_approval");
			if (!approvalMsg) return;

			// Update the approval message status
			approvalMsg.status = decision === "approve" ? "approved" : "rejected";

			// Clear the pending query
			delete session.pendingQueryId;

			if (decision === "approve") {
				// Execute the command and push its result as a tool_response
				const responseText = await agentTools.executeTerminalCommand(approvalMsg.command, approvalMsg.cwd, sessionId);
				session.messages.push({
					id: crypto.randomUUID(),
					role: "user",
					type: "tool_response",
					content: `[Tool Response: run_command]\n\n${responseText}`,
					timestamp: Date.now()
				});
			} else {
				// Deny: return the rejection message
				session.messages.push({
					id: crypto.randomUUID(),
					role: "user",
					type: "tool_response",
					content: `[Tool Response: run_command]\n\nThis run_command was denied by the user.`,
					timestamp: Date.now()
				});
			}

			session.lastModified = Date.now();
			await workspaceClient.setSession(sessionId, session);

			// Re-render the editor's history if this session is viewed
			if (am.isSessionViewed(sessionId)) {
				am.historyManager.render();
			}

			// Send updated session data back to remote clients so they can
			// re-render the approval card with its final status + tool response
			this._send({ type: "session_data_response", sessionId, session });

			// Resume the agent
			am.setSessionProcessing(sessionId, true, 'agent', null, session);
			am._updateTabStatus(sessionId, "running");
			const agent = new Agent(am, session, am.ai);
			await agent.run(null, null);
		} catch (e) {
			console.warn("[RemoteService] Failed to respond to approval:", e);
			this._send({ type: "error", sessionId, message: "Failed to respond to approval" });
		}
	}

	async _handleRespondPlan(msg) {
		const { sessionId, messageId, accepted, comment } = msg;
		const am = this._aiManager;
		if (!am || !sessionId) return;

		try {
			// Ensure the target session is active so proceedWithImplementationPlan works
			if (am.activeSessionId !== sessionId) {
				await am.switchSession(sessionId);
			}

			// Call the standard plan response flow
			await am.sessionsManager.proceedWithImplementationPlan(comment || "", accepted);

			// Send updated session data back to remote clients so they can
			// re-render the plan card with its final status
			this._send({ type: "session_data_response", sessionId, session: am.activeSession });
		} catch (e) {
			console.warn("[RemoteService] Failed to respond to plan:", e);
			this._send({ type: "error", sessionId, message: "Failed to respond to plan" });
		}
	}

	async _handleArchiveSession(msg) {
		const { sessionId } = msg;
		const am = this._aiManager;
		if (!am || !sessionId) return;

		try {
			const tab = am.sessionTabBar?.tabs?.find(t => t.config.id === sessionId);
			if (!tab) {
				this._send({ type: "error", message: `Session not found: ${sessionId}` });
				return;
			}
			await am.sessionsManager.closeSessionTab(sessionId, tab);
			// The tabs-updated event will trigger _pushSessionUpdate automatically.
		} catch (e) {
			console.warn("[RemoteService] Failed to archive session:", e);
			this._send({ type: "error", message: "Failed to archive session" });
		}
	}

	_setupStreamRelay() {
		const am = this._aiManager;
		// Permanent relay: forward ALL stream updates to the remote client.
		// The remote client filters by its own activeSessionId.
		am._remoteStreamCallback = (sid, messageId, fullResponse, updateData, phase, error) => {
			if (phase === "approval") {
				// Command approval is now pending — push full session data so the
				// remote client re-renders with the pending approval card.
				this._pushSessionData(sid);
				return;
			}

			if (phase === "done") {
				this._flushStream(sid);
				const doneMsg = { type: "done", sessionId: sid, messageId };
				// Check for pending command approval (agent halted for user decision)
				const session = am.runningSessions.get(sid)?.instance?.session
					|| (sid === am.activeSessionId ? am.activeSession : null);
				if (session?.pendingQueryId) {
					const approvalMsg = session.messages.find(m => m.id === session.pendingQueryId);
					if (approvalMsg) doneMsg.approval = approvalMsg;
				}
				this._send(doneMsg);
				return;
			}

			if (phase === "tool_done") {
				// Tool call completed — send a compact status update so the remote
				// client can flip the card badge from INVOKED to SUCCESS/FAILED.
				this._send({
					type: "tool_status",
					sessionId: sid,
					messageId,
					toolCallId: updateData?.toolCallId,
					toolName: updateData?.toolName,
					success: updateData?.success,
				});
				return;
			}

			if (phase === "error") {
				this._flushStream(sid);
				this._send({ type: "error", sessionId: sid, messageId, message: error || "Unknown error" });
				return;
			}

			// Throttle stream updates
			this._throttleStream(sid, messageId, fullResponse, updateData);
		};
	}

	_pushSessionData(sessionId) {
		const am = this._aiManager;
		const entry = am?.runningSessions?.get(sessionId);
		const session = entry?.instance?.session || entry?.session
			|| (sessionId === am?.activeSessionId ? am.activeSession : null);
		if (session) {
			this._send({ type: "session_data_response", sessionId, session });
		}
	}

	async _activateTab(sessionId) {
		const am = this._aiManager;
		if (!am || !am.sessionTabBar) return;
		let tab = am.sessionTabBar.tabs.find(t => t.config.id === sessionId);
		if (!tab) {
			// Tab doesn't exist yet — create it from session metadata
			let meta = am.allSessionMetadata.find(s => s.id === sessionId);
			if (!meta) {
				// Session not in local metadata (e.g. created in another window).
				// Fetch it from the workspace and add to metadata.
				try {
					const session = await workspaceClient.getSession(sessionId);
					if (!session) {
						console.warn("[RemoteService] Session not found:", sessionId);
						return;
					}
					meta = {
						id: session.id,
						name: session.name || "Untitled",
						createdAt: session.createdAt,
						lastModified: session.lastModified
					};
					am.allSessionMetadata.push(meta);
				} catch (e) {
					console.warn("[RemoteService] Failed to fetch session metadata:", e);
					return;
				}
			}
			tab = am.sessionTabBar.add({ name: meta.name, id: meta.id, defaultStatusIcon: "developer_board" });
			tab.on('dblclick', () => am.sessionsManager.renameCurrentSession());
		}
		// Set visual active state directly without triggering the click handler
		// (which would call switchSession again, causing a double switch)
		am.sessionTabBar.tabs.forEach(t => t.removeAttribute("active"));
		tab.setAttribute("active", "active");
	}

	_throttleStream(sessionId, messageId, fullResponse, updateData) {
		const now = Date.now();
		let state = this._streamState.get(sessionId);

		if (!state) {
			state = { lastSent: 0, pendingData: null, timer: null };
			this._streamState.set(sessionId, state);
		}

		state.pendingData = { messageId, fullResponse, updateData };

		const elapsed = now - state.lastSent;
		if (elapsed >= STREAM_THROTTLE_MS) {
			this._sendStreamUpdate(sessionId, state);
		} else if (!state.timer) {
			state.timer = setTimeout(() => {
				state.timer = null;
				const s = this._streamState.get(sessionId);
				if (s && s.pendingData) {
					this._sendStreamUpdate(sessionId, s);
				}
			}, STREAM_THROTTLE_MS - elapsed);
		}
	}

	_sendStreamUpdate(sessionId, state) {
		if (!state.pendingData) return;
		const { messageId, fullResponse, updateData } = state.pendingData;
		state.pendingData = null;
		state.lastSent = Date.now();

		// Build a compact update payload
		const compactUpdate = {};
		if (updateData) {
			if (updateData.toolCalls) compactUpdate.toolCalls = updateData.toolCalls;
			if (updateData.thought) compactUpdate.thought = updateData.thought;
			if (updateData.isThinking !== undefined) compactUpdate.isThinking = updateData.isThinking;
		}

		this._send({
			type: "stream_update",
			sessionId,
			messageId,
			fullResponse,
			updateData: compactUpdate
		});
	}

	_flushStream(sessionId) {
		const state = this._streamState.get(sessionId);
		if (state) {
			if (state.timer) {
				clearTimeout(state.timer);
				state.timer = null;
			}
			if (state.pendingData) {
				this._sendStreamUpdate(sessionId, state);
			}
			this._streamState.delete(sessionId);
		}
	}

	destroy() {
		if (this.ws) {
			this.ws.onclose = null;
			this.ws.close();
			this.ws = null;
		}
		this._streamState.clear();
	}
}

export default new RemoteService();
