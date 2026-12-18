// ai-manager.mjs
// Styles for this module are located in css/ai-manager.css
import { Block, Button, Icon, TabBar, TabItem, FileBar, ImageBar, SkillPicker, RootPicker, ContentFill } from "./elements.mjs"
import AIManagerHistory, { MAX_RECENT_MESSAGES_TO_PRESERVE } from "./ai-manager-history.mjs"
import AIManagerMessageRenderer from "./ai-manager-message-renderer.mjs" // NEW: Settings manager
import AIManagerSessions from "./ai-manager-sessions.mjs" // NEW: Sessions manager
import workspaceClient from "./workspace-client.mjs"
import agentTools from "./agent/agent-tools.mjs"
import AIConnections, { resolvePrefillTokens } from "./ai-connections.mjs"
import { Agent } from "./agent/agent.mjs"
import { SessionMigrator } from "./sessions/session-migrator.mjs"

import DiffHandler from "./tools/diff-handler.mjs"
import AgentBackup from "./agent/agent-backup.mjs"
import systemPromptBuilder from './genericSystemPrompt.mjs'; // NEW: For building prompts
import getAgentSystemPrompt from './ai-manager-agent-prompt.mjs'; // NEW: For building agent prompts
import hljs from "./tools/highlightjs.mjs"
import { tools } from "./ai-manager-tools-schema.mjs"
const MAX_PROMPT_HISTORY = 50 // This is now PER-SESSION

const promptEditorSettings = {
	useSoftTabs: false,
	tabSize: 4,
	newLineMode: "auto",
	fontSize: 12,
	fontFamily: "roboto mono",
	minLines: 3,
	maxLines: 20,
	wrap: true,
	indentedSoftWrap: false,
	showGutter: false,
	highlightActiveLine: false,
	showPrintMargin: false,

	enableBasicAutocompletion: true,
	enableLiveAutocompletion: true
}
class AIManager {
	constructor() {
		this.connectionsManager = AIConnections;
		this.activeAgent = null;
		this.messageRenderer = new AIManagerMessageRenderer(this);
		this.sessionsManager = new AIManagerSessions(this);

		// NEW: Default system prompt config
		this.systemPromptConfig = {
			specialization: "JavaScript (ECMAScript), HTML, CSS, and Node.js", technologies: [], avoidedTechnologies: [], tone: ["warm", "playful", "cheeky"],
		};

		this.panel = null;
		this.promptEditor = null; // Will hold the ACE editor instance
		this.conversationArea = null;
		this.chatContainer = null;
		this.fileBar = null; // NEW: for file context chips
		this.imageBar = null; // NEW: for image attachment thumbnails
		this.pendingImages = []; // NEW: cached images awaiting send
		this.submitButton = null;
		// Initialize markdown-it with highlight.js for code highlighting
		this.md = window.markdownit({ // hljs is available globally via <script> tag
			highlight: function (str, lang) {
				if (lang && hljs.getLanguage(lang)) {
					return hljs.highlight(str, { language: lang, ignoreIllegals: true }).value;
				}
				return '';
			}
		});

		this.historyManager = new AIManagerHistory(this);

		this.contextStaleNotice = null; // New element for context currency check
		this._emptyStateElement = null; // NEW: For empty state background
		this._contextStaleResolve = null; // To resolve/reject the context stale promise		
		this.useWorkspaceSettings = false;
		this.runningSessions = new Map(); // sessionId -> { type: 'chat'|'agent', controller: Agent|AI, responseBlock }
		this.glowingSessions = new Set(); // Set of sessionIds currently triggering the glow animation
		
		// Reference to the AI info display element
		this.aiInfoDisplay = null;
		this.thinkingBudgetSelect = null;
		this.editBufferDisplay = null; // NEW: Edit buffer display

		// Load summarization and mode settings defaults
		this.config = {
			summarizeThreshold: parseInt(localStorage.getItem("summarizeThreshold") || "85"),
			summarizeTargetPercentage: parseInt(localStorage.getItem("summarizeTargetPercentage") || "50"),
			defaultAgentMode: localStorage.getItem("defaultAgentMode") === "true",
			defaultPlanningMode: localStorage.getItem("defaultPlanningMode") !== "false",
			defaultForgivenessMode: localStorage.getItem("aiForgivenessMode") === "true",
			defaultOpenEditsForReview: localStorage.getItem("defaultOpenEditsForReview") !== "false",
			formatOnAgentSave: localStorage.getItem("formatOnAgentSave") === "true",
			maxSubAgents: parseInt(localStorage.getItem("maxSubAgents") || "3"),
			defaultAllowSubAgents: localStorage.getItem("defaultAllowSubAgents") !== "false",
			defaultAllowRunCommand: localStorage.getItem("defaultAllowRunCommand") !== "false",
			defaultSandboxCommands: localStorage.getItem("defaultSandboxCommands") !== "false",
			defaultSandboxNet: localStorage.getItem("defaultSandboxNet") === "true",
			defaultAutoMilestones: localStorage.getItem("defaultAutoMilestones") !== "false",
			defaultAutoRollbackOnFailures: localStorage.getItem("defaultAutoRollbackOnFailures") === "true",
			defaultAutoRollbackThreshold: parseInt(localStorage.getItem("defaultAutoRollbackThreshold") || "3", 10),
			enableGlowAnimation: localStorage.getItem("aiEnableGlowAnimation") !== "false",
			commandPolicy: AIManager._loadCommandPolicy(),
			modelLeadPruning: localStorage.getItem("modelLeadPruning") === "true",
			allowExpandedScratchpad: localStorage.getItem("allowExpandedScratchpad") === "true",
		};
		// NEW: Session TabBar properties
		this.sessionTabBar = null;
		this.newSessionButton = null;
		this.settingsButton = null; // NEW: Reference for settings button
		this.glowAnimationButton = null;
		this.glowAnimationEnabled = this.config.enableGlowAnimation;

		this.saveWorkspaceTimeout = null; // For debouncing workspace saves from _dispatchContextUpdate
		this.agentMode = false; // NEW: Toggle between standard chat and agentic tool loop
		this.agentModeToggle = null;
		this.planningMode = false; // NEW: Toggle planning mode
		this.planningModeToggle = null;
		this.forgivenessMode = false; // NEW: Toggle Permission vs Forgiveness mode
		this.openEditsForReview = true; // Toggle opening files in tabs for review
		this.allowRunCommand = localStorage.getItem("aiAllowRunCommand") === "true"; // Toggle command tool availability
		this.rawViewMode = false; // NEW: Tracks alternate expander raw view
		this.rawViewButton = null;
		this.autoContinue = localStorage.getItem("aiAutoContinue") === "true"; // NEW: Auto-continue on agent loop halt
		this.consecutiveHaltCount = 0; // NEW: Track consecutive loop halts
		this.haltBar = null; // NEW: Persistent halt notification bar
	}

	get ai() {
		if (!this.activeSession) return null;
		const connId = this.activeSession.connectionId || AIConnections.defaultConnectionId;
		return AIConnections.getInstance(connId);
	}

	async init(panel) {
		this.panel = panel;
		AIConnections.init();
		
		// Listen for connection updates to redraw the Connection Selector
		window.addEventListener('connections-changed', () => {
			this._updateAIInfoDisplay();
			this._updatePromptAreaPlaceholder();
			this.historyManager.render();
		});

		await this.loadSettings();
		this._loadSystemPromptConfig(); // NEW: Load prompt settings

		// Try initializing the active connection
		try {
			const activeConn = this.ai;
			if (activeConn) {
				await activeConn.init();
			}
		} catch (error) {
			console.error("AIManager: Error initializing AI connection:", error);
			this.historyManager.addMessage({
				type: "system_message",
				content: `Error initializing AI connection. Please check your config. Details: ${error.message}`,
				timestamp: Date.now(),
			}, false);
			this._isProcessing = false;
			this._setButtonsDisabledState(false);
		}

		// Load summarization settings from storage, overriding defaults
		const storedSummarizeThreshold = localStorage.getItem("summarizeThreshold");
		if (storedSummarizeThreshold !== null) {
			this.config.summarizeThreshold = parseInt(storedSummarizeThreshold);
		}
		const storedSummarizeTargetPercentage = localStorage.getItem("summarizeTargetPercentage");
		if (storedSummarizeTargetPercentage !== null) {
			this.config.summarizeTargetPercentage = parseInt(storedSummarizeTargetPercentage);
		}

		this._createUI();
		this._initPromptEditor();
		this._setupPanel();

		this._updateAIInfoDisplay();
		this._updatePromptAreaPlaceholder(); // Ensure placeholder is correct after init
		this._updateAgentProgressPanel();
		window.addEventListener('setting-changed', this._handleSettingChangedExternally.bind(this));
	}

	async getSystemPrompt(session = null) {
		const targetSession = session || this.activeSession;
		if (targetSession && targetSession.systemPromptOverride) {
			return targetSession.systemPromptOverride;
		}
		let basePrompt = "";
		const targetAgentMode = targetSession ? (targetSession.agentMode ?? this.agentMode) : this.agentMode;
		const targetPlanningMode = targetSession ? (targetSession.planningMode ?? this.planningMode) : this.planningMode;
		if (targetAgentMode) {
			const activeAi = targetSession?.connectionId ? AIConnections.getInstance(targetSession.connectionId) : this.ai;
			const modelName = (activeAi && activeAi.config && activeAi.config.model) ? activeAi.config.model.toLowerCase() : '';
			const supportsJSONTools = !!(activeAi && activeAi.supportsJSONTools);
			
			const hasPlan = !!targetSession?.implementationPlan;
			const hasTasks = !!targetSession?.taskList;
			const hasAcceptedPlan = targetSession?.messages?.some(m => m.planStatus === "accepted") || false;
			
			let hasCompletedAllTasks = false;
			if (hasTasks && targetSession?.taskList) {
				hasCompletedAllTasks = !targetSession.taskList.includes("- [ ]") && !targetSession.taskList.includes("* [ ]");
			}

			const sessionThinking = targetSession?.thinkingLevel;
			const effectiveThinkingLevel = (sessionThinking && sessionThinking !== "auto")
				? sessionThinking
				: (activeAi?.config?.thinkingLevel || "medium");
			const isNativeReasoning = !!(activeAi && activeAi.supportsReasoning && effectiveThinkingLevel !== "off" && !targetSession?.disableReasoning);

			const effectiveFolders = this.getEffectiveWorkspaceFolders(targetSession);

			basePrompt = getAgentSystemPrompt(modelName, {
				supportsJSONTools,
				supportsParallelTools: !!(activeAi && activeAi.supportsParallelTools),
				isSubAgent: !!(targetSession && targetSession.parentId),
				hasPlan,
				hasTasks,
				hasAcceptedPlan,
				hasCompletedAllTasks,
				planningMode: targetPlanningMode,
isNativeReasoning,
				workspaceFolders: effectiveFolders,
			primaryRoot: targetSession?.primaryRoot || '',
			enableModelLeadPruning: targetSession?.enableModelLeadPruning ?? (this.config.modelLeadPruning === true)
		});
		} else {
			basePrompt = systemPromptBuilder(this.getSystemPromptConfig());
		}

		// Persistent memory scratch-pad: read .agents/AGENTS.md from active workspace roots
		const folders = this.getEffectiveWorkspaceFolders(targetSession);
		const hints = [];
		for (const folder of folders) {
			try {
				const filePath = `${folder}/.agents/AGENTS.md`;
				const fileData = await window.conduit.wsRead(filePath);
				if (fileData && !fileData.error) {
					let content = "";
					if (fileData.data) {
						try {
							content = decodeURIComponent(escape(atob(fileData.data)));
						} catch (e) {
							try {
								content = atob(fileData.data);
							} catch (e2) {
								content = fileData.data;
							}
						}
					} else if (fileData.content) {
						content = fileData.content;
					}
					if (content) {
						hints.push(content.trim());
					}
				}
			} catch (e) {
				// Ignore if file doesn't exist or is unreachable
			}
		}

		if (hints.length > 0) {
			const compiledHints = hints.join("\n\n---\n\n");
			basePrompt += `\n\n=== AGENT HINTS FOR CADENCE ===\n\n${compiledHints}\n================================`;
		}

		// Skills interpreter: load and match active skills based on user's query
		// Skills interpreter: load and match active skills based on user's query and pinned status
		try {
			const lastUserMsg = targetSession?.messages?.filter(m => m.role === "user" || m.type === "user")?.pop();
			const userPromptText = lastUserMsg ? lastUserMsg.content : "";
			
			const allParsedSkills = await this._loadAllParsedSkills(targetSession);
			const pinnedSkillNames = targetSession?.pinnedSkills || [];
			
			// 1. Get ephemeral skills (matched via relevance)
			const ephemeralSkills = await this._loadAndMatchSkills(userPromptText, allParsedSkills);
			
			// 2. Get persistent skills (pinned)
			const pinnedSkills = allParsedSkills.filter(s => pinnedSkillNames.includes(s.name));
			
			// 3. Combine and de-duplicate
			const activeSkills = new Map();
			
			// Add pinned first
			for (const skill of pinnedSkills) {
				activeSkills.set(skill.name, { name: skill.name, body: skill.body });
			}
			
			// Add ephemeral (if not already in pinned)
			for (const skill of ephemeralSkills) {
				if (!activeSkills.has(skill.name)) {
					activeSkills.set(skill.name, skill);
				}
			}

			for (const skill of activeSkills.values()) {
				basePrompt += `\n\n=== ACTIVE SKILL: ${skill.name} ===\n\n${skill.body}\n================================`;
				if (this.fileBar) {
					this.fileBar.addSkill({ name: skill.name, id: `skillchip-${skill.name}` });
				}
			}
		} catch (err) {
			console.warn("[AIManager] Failed to load/match skills:", err);
		}

		return basePrompt;
	}

	getEffectiveWorkspaceFolders(session = null) {
		const allFolders = window.workspace?.folders || [];
		if (allFolders.length === 0) return [];

		const targetSession = session || this.activeSession;
		const pinnedRoots = targetSession?.pinnedRoots || [];
		if (pinnedRoots.length > 0) {
			const filtered = allFolders.filter(f => {
				const normF = f.replace(/\\/g, '/').replace(/\/+$/, '');
				const nameF = normF.split('/').filter(Boolean).pop() || normF;
				return pinnedRoots.some(p => {
					const normP = p.replace(/\\/g, '/').replace(/\/+$/, '');
					const nameP = normP.split('/').filter(Boolean).pop() || normP;
					return normF === normP || normF.endsWith('/' + normP) || nameF === nameP;
				});
			});
			if (filtered.length > 0) return filtered;
			return pinnedRoots;
		}

		return allFolders;
	}

	/**
	 * Builds the short display path inserted by the "@" autocomplete.
	 * - Single effective root: the path relative to that root (e.g. app/js/agent/agent-tools.mjs)
	 * - Multiple effective roots: the root's basename plus the relative path
	 *   (e.g. dev.jakbox.cadence/app/js/agent/agent-tools.mjs), so files are unambiguous
	 *   without exposing the full path to the root.
	 * Accepts a relative (fileList) path or an absolute (symbol indexer) path.
	 * Returns the input unchanged when no root relationship can be established.
	 */
	_shortDisplayPath(path, effectiveRoots = []) {
		const p = String(path || '').replace(/\\/g, '/');
		const normRoots = effectiveRoots
			.map(r => String(r).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, ''))
			.filter(r => r.length > 0);
		if (!p || normRoots.length === 0) return p;

		// Find the longest root the path is under (relatively or as a slash-bounded
		// segment of an absolute path). Longest-first avoids prefix collisions.
		let matchRoot = '';
		for (const root of [...normRoots].sort((a, b) => b.length - a.length)) {
			const rel = p.startsWith(root + '/') ? p.slice(root.length + 1) : null;
			const relInAbs = !rel && p.includes(`/${root}/`) ? p.slice(p.lastIndexOf(`/${root}/`) + root.length + 1) : null;
			const candidate = rel || relInAbs;
			if (candidate) {
				matchRoot = root;
				break;
			}
		}
		if (!matchRoot) return p;

		const rel = p.startsWith(matchRoot + '/')
			? p.slice(matchRoot.length + 1)
			: p.slice(p.lastIndexOf(`/${matchRoot}/`) + matchRoot.length + 1);

		if (normRoots.length === 1) {
			return rel;
		}
		const basename = matchRoot.split('/').filter(Boolean).pop() || matchRoot;
		return `${basename}/${rel}`;
	}

	async _loadAllParsedSkills(session = null) {
		const folders = this.getEffectiveWorkspaceFolders(session);
		const roots = [...folders.map(f => `${f}/.agents/skills`), "/home/jason/.gemini/config/skills"];
		const parsedSkills = [];

		for (const root of roots) {
			try {
				const listResp = await window.conduit.wsList(root);
				if (listResp && listResp.data) {
					const dirs = listResp.data.filter(item => item.isDir);
					for (const dir of dirs) {
						const skillPath = `${root}/${dir.name}/SKILL.md`;
						try {
							const fileResp = await window.conduit.wsRead(skillPath);
							let content = "";
							if (fileResp && !fileResp.error) {
								if (fileResp.data) {
									try {
										content = decodeURIComponent(escape(atob(fileResp.data)));
									} catch (e) {
										content = atob(fileResp.data);
									}
								} else if (fileResp.content) {
									content = fileResp.content;
								}
							}
							if (content) {
								// Helper to clean/parse frontmatter
								const parseFrontmatter = (text) => {
									const match = text.match(/^---\r?\n([\s\S]+?)\r?\n---/);
									if (!match) return { metadata: {}, body: text };
									const yamlText = match[1];
									const body = text.substring(match[0].length).trim();
									
									const metadata = {};
									const lines = yamlText.split("\n");
									for (const line of lines) {
										const colonIdx = line.indexOf(":");
										if (colonIdx !== -1) {
											const key = line.substring(0, colonIdx).trim().toLowerCase();
											const val = line.substring(colonIdx + 1).trim();
											metadata[key] = val;
										}
									}
									return { metadata, body };
								};

								const { metadata, body } = parseFrontmatter(content);
								parsedSkills.push({
									name: metadata.name || dir.name,
									path: skillPath,
									content,
									metadata,
									body
								});
							}
						} catch (e) {
							// SKILL.md not found or error reading it
						}
					}
				}
			} catch (e) {
				// Root directory doesn't exist or is unreachable
			}
		}
		return parsedSkills;
	}

	async _loadAndMatchSkills(userPrompt, allParsedSkills) {
		if (!userPrompt) return [];

		// Relevance matcher
		const isSkillRelevant = (prompt, name, description) => {
			if (!prompt) return false;
			const cleanPrompt = prompt.toLowerCase();
			const cleanName = name.toLowerCase();
			const cleanDesc = (description || "").toLowerCase();
			
			if (cleanPrompt.includes(cleanName)) return true;
			
			const stopwords = new Set(["about", "these", "those", "their", "there", "would", "could", "should", "using", "under", "after", "before"]);
			const keywords = cleanDesc
				.split(/[^a-z0-9]+/)
				.filter(w => w.length > 4 && !stopwords.has(w));
				
			let matchCount = 0;
			for (const keyword of keywords) {
				if (cleanPrompt.includes(keyword)) {
					matchCount++;
					if (keyword.length > 7) return true;
				}
			}
			return matchCount >= 2;
		};

		const matchedSkills = [];
		const addedSkills = new Set();

		for (const skill of allParsedSkills) {
			const skillName = skill.name;
			const skillDesc = skill.metadata.description || "";
			
			if (addedSkills.has(skillName)) continue;
			
			if (isSkillRelevant(userPrompt, skillName, skillDesc)) {
				addedSkills.add(skillName);
				matchedSkills.push({
					name: skillName,
					body: skill.body
				});
			}
		}
		
		return matchedSkills;
	}

	/**
	 * NEW: Gets the active system prompt configuration, checking workspace first.
	 * @returns {object} The active system prompt configuration.
	 */
	getSystemPromptConfig() {
		const hasWorkspaceConfig = window.workspace?.systemPromptConfig && Object.keys(window.workspace.systemPromptConfig).length > 0;
		return hasWorkspaceConfig ? window.workspace.systemPromptConfig : (window.app?.systemPromptConfig || this.systemPromptConfig);
	}

	/**
	 * NEW: Loads the system prompt config from the correct source (workspace or app).
	 */
	_loadSystemPromptConfig() {
		const hasWorkspaceConfig = !!(window.workspace?.systemPromptConfig && Object.keys(window.workspace.systemPromptConfig).length > 0);
		this.systemPromptConfig = hasWorkspaceConfig ? window.workspace.systemPromptConfig : (window.app?.systemPromptConfig || this.systemPromptConfig);
	}

	/**
	 * NEW: Callback for the settings manager to save system prompt settings.
	 * @param {object} config - The new system prompt configuration.
	 * @param {boolean} useWorkspaceSettings - Whether to save to workspace or global app config.
	 */
	saveSystemPromptConfig(config, useWorkspaceSettings) {
		if (useWorkspaceSettings) {
			window.workspace.systemPromptConfig = config;
			if (window.app.systemPromptConfig) delete window.app.systemPromptConfig; // Clear global if using workspace
			if (window.saveWorkspace) window.saveWorkspace();
		} else {
			window.app.systemPromptConfig = config;
			if (window.workspace.systemPromptConfig) delete window.workspace.systemPromptConfig; // Clear workspace if using global
			if (window.saveAppConfig) window.saveAppConfig(); // Persist global settings
		}
	}

	set editor(editor) {
		if (this.ai) {
			this.ai.editor = editor
		}
	}

	get editor() {
		return this.ai?.editor
	}

	focus() {
		this.promptEditor?.focus()
	}

	_setupPanel() {
		this.panel.setAttribute("id", "ai-panel")
	}

	_createUI() {
		// --- Session TabBar UI ---
		this.sessionTabBar = new TabBar();
		this.sessionTabBar.classList.add('ai-session-tabs');
		this.sessionTabBar.setAttribute('slim', '');
		this.sessionTabBar.classList.add('tabs-inverted');
		this.sessionTabBar.exclusiveDropType = "ai-tab"
		this.sessionTabBar.click = (e) => this.switchSession(e.tab.config.id);
		this.sessionTabBar.close = (e) => this.sessionsManager.closeSessionTab(e.tab.config.id, e.tab);

		const aiMenu = document.getElementById("ai_tab_context");
		if (aiMenu) {
			// Capability toggles keep the menu open (cancel the close-on-click
			// timeout) so several toggles can be flipped in one session. The
			// listeners attach once here (static menu items), not per right-click.
			for (const cmd of ["toggle_run_command", "toggle_sandbox", "toggle_net", "toggle_subagents", "toggle_planning"]) {
				const item = aiMenu.querySelector(`ui-menu-item[command="${cmd}"]`);
				if (!item) continue;
				item.addEventListener("click", (ev) => ev.stopPropagation());
				// The capability slider is a pure visual state indicator: it never
				// toggles itself. The flip is driven solely by the MenuItem click
				// (aiMenu.click -> _toggleSessionCapability), which re-syncs the
				// checkbox via _refreshAiContextMenu. This keeps a single source of
				// truth and avoids a double-flip from the native label toggle.
				const switchEl = document.createElement("label");
				switchEl.className = "menu-capability-switch";
				const input = document.createElement("input");
				input.type = "checkbox";
				input.className = "menu-capability-toggle";
				input.id = `ai_ctx_toggle_${cmd}`;
				const slider = document.createElement("span");
				slider.className = "menu-capability-slider round";
				// The checkbox is a pure visual indicator: preventDefault the native
				// toggle so the checkbox never flips on its own. The click still
				// bubbles to the MenuItem handler (aiMenu.click -> _toggleSessionCapability)
				// which is the sole flip path and re-syncs input.checked via
				// _refreshAiContextMenu. No stopPropagation here — the item handler
				// must still receive the event.
				input.addEventListener("change", (ev) => {
					ev.preventDefault();
				});
				input.addEventListener("click", (ev) => {
					ev.preventDefault();
				});
				switchEl.appendChild(input);
				switchEl.appendChild(slider);
				// Replace the keyTag slot (on/off/inherited text) with the slider.
				const tag = item._tag;
				if (tag) {
					tag.empty();
					tag.appendChild(switchEl);
				} else {
					item.appendChild(switchEl);
				}
			}
			// Store the right-clicked tab so the click handler can resolve its session.
			this.sessionTabBar.context = (e) => {
				aiMenu._activeTab = e.tab;
				// Await the async refresh (session fetch) so the toggle items show
				// current values before the menu is positioned and faded in.
				void (async () => {
					const tab = e.tab;
					await this._refreshAiContextMenu(tab);
					// Guard against a stale tab: a newer right-click superseded this one.
					if (aiMenu._activeTab !== tab) return;
					aiMenu.showAt(e);
				})();
			};
			aiMenu.click = (action) => {
				const tab = aiMenu._activeTab;
				if (!tab) return;
				const sessionId = tab.config.id;

				if (action === "rename") {
					this.switchSession(sessionId);
					this.sessionsManager.renameCurrentSession();
				} else if (action === "copy") {
					this.sessionsManager.copySession(sessionId);
				} else if (action === "terminal") {
					void this._openSandboxAwareTerminal(sessionId);
				} else if (action === "archive") {
					this.sessionsManager.closeSessionTab(sessionId, tab);
				} else if (action === "delete") {
					this.sessionsManager.deleteSession(sessionId, tab);
				} else if (action === "preview") {
					this.previewSessionHistory(sessionId);
				} else if (action === "toggle_run_command" || action === "toggle_sandbox" || action === "toggle_net" || action === "toggle_subagents" || action === "toggle_planning") {
					void (async () => {
						await this._toggleSessionCapability(sessionId, action);
						// The menu stays open for consecutive toggles; re-render the
						// items in place so the flipped state (glyph/checked/tag)
						// and the terminal item label are visible immediately.
						if (aiMenu._activeTab === tab) void this._refreshAiContextMenu(tab);
					})();
				}
			};
		}


		this.newSessionButton = new Button("");
		this.newSessionButton.icon = "add_comment";
		this.newSessionButton.title = "New Chat";
		this.newSessionButton.classList.add('new-session-button');
		this.newSessionButton.on('click', () => this.createNewSession());

		this.historyButton = new Button("");
		this.historyButton.icon = "history";
		this.historyButton.title = "Chat History";
		this.historyButton.classList.add('history-button');
		this.historyButton.on('click', () => this.sessionsManager.showHistoryModal());

		this.settingsButton = new Button("");
		this.settingsButton.icon = "settings";
		this.settingsButton.classList.add("settings-button");
		this.settingsButton.onclick = () => this.toggleSettingsPanel();

		this.rawViewButton = new Button("");
		this.rawViewButton.icon = "unfold_more";
		this.rawViewButton.title = "Toggle Raw / Expander View";
		this.rawViewButton.classList.add("raw-view-button");
		this.rawViewButton.onclick = () => this.toggleRawView();

		this.condensedViewMode = false;
		this.condensedViewButton = new Button("");
		this.condensedViewButton.icon = "compress";
		this.condensedViewButton.title = "Toggle Condensed / Detailed View (Shows current & previous turn only)";
		this.condensedViewButton.classList.add("condensed-view-button");
		this.condensedViewButton.onclick = () => this.toggleCondensedView();

		this.glowAnimationButton = new Button("");
		this.glowAnimationButton.icon = this.glowAnimationEnabled ? "blur_on" : "blur_off";
		this.glowAnimationButton.title = this.glowAnimationEnabled ? "Disable Glowing Blob Animation" : "Enable Glowing Blob Animation";
		this.glowAnimationButton.classList.add("glow-animation-button");
		this.glowAnimationButton.classList.toggle("active", this.glowAnimationEnabled);
		this.glowAnimationButton.onclick = () => this.toggleGlowAnimation();

		this.sessionTabBar.append(this.historyButton, this.newSessionButton)

		// --- NEW FileBar and Context Progress Bar ---
		const fileBarContainer = new Block();
		fileBarContainer.classList.add('ai-filebar-container');

		this.fileBar = new FileBar();
		this.fileBar.classList.add('ai-file-context-bar');
		this.fileBar.addRootsButton(async () => {
			const picker = new RootPicker(this);
			window.modal.snapshot(); // capture any modal below before replacing content
			window.modal.inner.innerHTML = '';
			window.modal.inner.append(picker);
			window.modal.actionBar.empty();

			const closeBtn = new Button('Close');
			closeBtn.icon = 'close';
			closeBtn.className = 'theme-button';
			closeBtn.onclick = () => window.modal.hide(false);
			window.modal.actionBar.append(closeBtn);
			await window.modal.show();
		});
		this.fileBar.addLibraryButton(async () => {
			const picker = new SkillPicker(this);
			window.modal.snapshot(); // capture any modal below before replacing content
			window.modal.inner.innerHTML = '';
			window.modal.inner.append(picker);
			window.modal.actionBar.empty();

			const createBtn = new Button('New Skill');
			createBtn.icon = 'add';
			createBtn.className = 'theme-button secondary';
			createBtn.onclick = () => picker.showEditor(null);
			window.modal.actionBar.append(createBtn);

			const closeBtn = new Button('Close');
			closeBtn.icon = 'close';
			closeBtn.className = 'theme-button';
			closeBtn.onclick = () => window.modal.hide(false);
			window.modal.actionBar.append(closeBtn);
			await window.modal.show();
		});
		// Listen for requests to remove a file, originating from a chip's close button
		this.fileBar.on('file-remove-request', (e) => {
			const fileId = e.detail.fileId;
			// Find the message before it gets deleted to retrieve the filename
			const fileMessage = this.activeSession?.messages.find(m => m.id === fileId);
			if (fileMessage) {
				this.historyManager.addMessage({
					type: 'system_message',
					content: `**${fileMessage.filename}** removed from this context.`,
					timestamp: Date.now()
				}, false);
			}
			// Proceed with the deletion
			this.historyManager._handleDeleteFileContextItem(fileId);
		});
		
		this.fileBar.on('skill-remove-request', async (e) => {
			const skillName = e.detail.skillName;
			if (this.activeSession) {
				// If it's a pinned skill, remove it from the session's pinnedSkills
				if (this.activeSession.pinnedSkills && this.activeSession.pinnedSkills.includes(skillName)) {
					this.activeSession.pinnedSkills = this.activeSession.pinnedSkills.filter(s => s !== skillName);
					await workspaceClient.setSession(this.activeSession.id, this.activeSession);
				}
				// Always remove the chip from the bar
				this.fileBar.remove(`skillchip-${skillName}`);

				// Provide feedback
				this.historyManager.addMessage({
					type: 'system_message',
					content: `**${skillName}** skill removed from context.`,
					timestamp: Date.now()
				}, false);
			}
		});

		this.fileBar.on('root-remove-request', async (e) => {
			const rootPath = e.detail.rootPath;
			if (this.activeSession) {
				const matchingFolder = (window.workspace?.folders || []).find(f => f === rootPath) || rootPath;
				const norm = matchingFolder.replace(/\\/g, '/').replace(/\/+$/, '');
				const rootName = norm.split('/').filter(Boolean).pop() || matchingFolder;

				if (this.activeSession.pinnedRoots) {
					this.activeSession.pinnedRoots = this.activeSession.pinnedRoots.filter(r => r !== rootPath && r !== rootName);
					await workspaceClient.setSession(this.activeSession.id, this.activeSession);
				}
				// Always remove the chip from the bar
				this.fileBar.remove(`rootchip-${rootPath}`);

				// Provide feedback
				this.historyManager.addMessage({
					type: 'system_message',
					content: `**${rootName}** root unpinned from context.`,
					timestamp: Date.now()
				}, false);
			}
		});

		this.fileBar.on('file-mode-toggle', (e) => {
			const fileId = e.detail.fileId;
			const mode = e.detail.mode;
			const fileMessage = this.activeSession?.messages.find(m => m.id === fileId);
			if (fileMessage) {
				fileMessage.mode = mode;
				if (mode === 'outline' && !fileMessage.outline) {
					window.conduit.wsGetOutline(fileMessage.id).then(res => {
						fileMessage.outline = res.data;
						this.historyManager.render();
						this._dispatchContextUpdate("file_mode_changed");
					}).catch(err => console.error("Failed to get outline", err));
				} else {
					this._dispatchContextUpdate("file_mode_changed");
				}
			}
		});
		this.progressBar = this._createProgressBar();
		fileBarContainer.append(this.fileBar, this.progressBar);

		// --- Other UI Elements ---
		this._autoscrollEnabled = true;
		this._isProgrammaticScroll = false;
		this._lastScrollTop = 0;
		this._lastScrollHeight = 0;
		this._lastClientHeight = 0;

		this.conversationArea = this._createConversationArea();
		
		const self = this;
		let desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
		if (!desc) {
			desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop');
		}
		if (desc) {
			Object.defineProperty(this.conversationArea, 'scrollTop', {
				get() {
					return desc.get.call(this);
				},
				set(val) {
					if (val === this.scrollHeight) {
						self.scrollToBottom(true);
					} else {
						desc.set.call(this, val);
					}
				},
				configurable: true
			});
		}

		this.conversationArea.addEventListener("scroll", () => {
			const activeSubAgentSessionId = this.activeSession?.activeSubAgentSessionId;
			const currentScrollTop = this.conversationArea.scrollTop;
			const currentScrollHeight = this.conversationArea.scrollHeight;
			const currentClientHeight = this.conversationArea.clientHeight;

			if (activeSubAgentSessionId && this.activeSubAgentSession) {
				this.activeSubAgentSession.scrollTop = currentScrollTop;
				this.activeSubAgentSession.autoscrollEnabled = this._autoscrollEnabled;
			} else if (this.activeSession) {
				this.activeSession.scrollTop = currentScrollTop;
				this.activeSession.autoscrollEnabled = this._autoscrollEnabled;
			}

			// If the scrollHeight or clientHeight changed, the scroll event is likely triggered by
			// a height change/layout shift rather than manual user interaction.
			if (currentScrollHeight !== this._lastScrollHeight || currentClientHeight !== this._lastClientHeight) {
				this._lastScrollTop = currentScrollTop;
				this._lastScrollHeight = currentScrollHeight;
				this._lastClientHeight = currentClientHeight;
				return;
			}

			if (this._isProgrammaticScroll) {
				this._lastScrollTop = currentScrollTop;
				return;
			}

			if (currentScrollTop < this._lastScrollTop) {
				// User scrolled upwards!
				this._autoscrollEnabled = false;
				this._showAutoscrollChip();
			} else {
				// User scrolled downwards (or stayed same)
				const distanceToBottom = Math.max(0, currentScrollHeight - currentClientHeight) - Math.ceil(currentScrollTop);
				if (distanceToBottom <= 10) {
					this._autoscrollEnabled = true;
					this._hideAutoscrollChip();
				}
			}

			if (activeSubAgentSessionId && this.activeSubAgentSession) {
				this.activeSubAgentSession.autoscrollEnabled = this._autoscrollEnabled;
			} else if (this.activeSession) {
				this.activeSession.autoscrollEnabled = this._autoscrollEnabled;
			}

			this._lastScrollTop = currentScrollTop;
			this._lastScrollHeight = currentScrollHeight;
			this._lastClientHeight = currentClientHeight;
		});
		this.submitButton = this._createSubmitButton();
		const promptContainer = this._createPromptContainer();

		this.chatContainer = new Block();
		this.chatContainer.classList.add('ai-chat-container');
		this.undulatingGlow = this._createUndulatingGlow();
		this.editBufferDisplay = this._createEditBufferDisplay();
		this._emptyStateElement = this._createEmptyStateElement();
		this.chatContainer.append(fileBarContainer, this.editBufferDisplay, this.conversationArea, this._emptyStateElement, this.undulatingGlow);

		// Listen for file focus requests from chips in the conversation area
		this.chatContainer.addEventListener('file-focus-request', async (e) => {
			let path = e.detail.path;
			const targetLine = e.detail.line !== undefined ? parseInt(e.detail.line, 10) : null;
			try {
				if (agentTools && typeof agentTools._resolveAndValidatePath === 'function') {
					path = agentTools._resolveAndValidatePath(path);
				}
			} catch (err) {
				console.warn("[AIManager] Failed to resolve path relative to workspace:", err);
			}

			let tab = await this.ai._getTabSessionByPath(path);
			if (!tab && window.ui?.fileList?.open) {
				await window.ui.fileList.open(path);
				tab = await this.ai._getTabSessionByPath(path);
			}
			if (tab) {
				tab.click();
				const getTargetEd = () => {
					const editor = window.editors?.find(ed => ed.id?.includes(tab.config?.session?.id));
					return editor || (tab.config?.session && tab.config.session.editor) || tab.config?.editor || window.currentEditor || window.ui?.currentEditor;
				};
				const applyLineAndFocus = (ed) => {
					if (ed) {
						if (targetLine && !isNaN(targetLine) && typeof ed.gotoLine === 'function') {
							ed.gotoLine(targetLine, 0, true);
						}
						if (typeof ed.focus === 'function') {
							ed.focus();
						}
					}
				};
				applyLineAndFocus(getTargetEd());
				// Wait for the tab switch to complete and ensure focus and line navigation
				setTimeout(() => {
					applyLineAndFocus(getTargetEd());
				}, 100);
			} else if (targetLine && !isNaN(targetLine)) {
				const curEd = window.currentEditor || window.ui?.currentEditor;
				if (curEd) {
					if (typeof curEd.gotoLine === 'function') {
						curEd.gotoLine(targetLine, 0, true);
					}
					if (typeof curEd.focus === 'function') {
						curEd.focus();
					}
				}
			}
		});

		this.panel.append(this.chatContainer, this.sessionTabBar, promptContainer);
	}

	_createEditBufferDisplay() {
		const display = new Block();
		display.classList.add("edit-buffer-display");
		display.style.display = "none";
		display.innerHTML = `
			<div class="header">Pending Edits</div>
			<div class="file-list"></div>
			<div style="display: flex; gap: 8px; margin-top: 8px;">
				<button class="commit-button theme-button">Commit All</button>
				<button class="discard-button theme-button secondary" style="background: var(--bg-hover); color: var(--text-color);">Discard All</button>
			</div>
		`;
		display.querySelector(".commit-button").onclick = async () => {
			await agentTools.commitEdits();
			this._renderEditBuffer();
		};
		display.querySelector(".discard-button").onclick = async () => {
			const confirmed = await window.modal.confirm("Are you sure you want to discard all pending edits? This will undo all changes made by the AI agent to your active buffers.", "Discard Pending Edits");
			if (confirmed) {
				await agentTools.discardEdits();
				this._renderEditBuffer();
			}
		};
		return display;
	}

	async _renderEditBuffer() {
		if (!this.editBufferDisplay) return;
		const buffer = agentTools.getEditBuffer();
		const files = Object.keys(buffer);
		if (files.length === 0) {
			this.editBufferDisplay.style.display = "none";
			return;
		}
		this.editBufferDisplay.style.display = "block";
		const list = this.editBufferDisplay.querySelector(".file-list");
		list.innerHTML = files.map(f => `<div title="${this._escapeHtml(f)}">${this._escapeHtml(f.split('/').pop())}</div>`).join('');
	}

	_updateAgentProgressPanel() {
		document.querySelectorAll('.plan-tasks-view').forEach(view => {
			if (window.ui.renderPlanTasksView) {
				window.ui.renderPlanTasksView(view);
			}
		});
	}

	_createConversationArea() {
		const conversationArea = new Block()
		conversationArea.classList.add("conversation-area")
		return conversationArea
	}

	_shouldAutoScroll() {
		if (!this.conversationArea) return false;
		if (!this._autoscrollEnabled) return false;
		// Use Math.ceil to handle fractional scroll positions from high-DPI screens or browser zoom
		// We use Math.max to avoid negative distances if scrollHeight < clientHeight
		const distanceToBottom = Math.max(0, this.conversationArea.scrollHeight - this.conversationArea.clientHeight) - Math.ceil(this.conversationArea.scrollTop);
		return distanceToBottom <= 50;
	}

	scrollToBottom(force = false) {
		if (!this.conversationArea) return;
		if (!force && !this._shouldAutoScroll()) return;

		this._isProgrammaticScroll = true;
		const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop') || Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop');
		if (desc && desc.set) {
			desc.set.call(this.conversationArea, this.conversationArea.scrollHeight);
		} else {
			this.conversationArea.scrollTop = this.conversationArea.scrollHeight;
		}
		this._lastScrollTop = this.conversationArea.scrollTop;
		this._lastScrollHeight = this.conversationArea.scrollHeight;
		this._lastClientHeight = this.conversationArea.clientHeight;
		setTimeout(() => {
			this._isProgrammaticScroll = false;
		}, 0);
	}

	_showAutoscrollChip() {
		if (!this._autoscrollChip) {
			this._autoscrollChip = new Button("autoscroll");
			this._autoscrollChip.setIcon("arrow_downward");
			this._autoscrollChip.classList.add("autoscroll-chip");
			this._autoscrollChip.onclick = () => {
				this._autoscrollEnabled = true;
				this.scrollToBottom(true);
				this._hideAutoscrollChip();
			};
			this.chatContainer.appendChild(this._autoscrollChip);
		}
		this._autoscrollChip.classList.add("visible");
	}

	_hideAutoscrollChip() {
		if (this._autoscrollChip) {
			this._autoscrollChip.classList.remove("visible");
		}
	}

	_createProgressBar() {
		const progressBar = document.createElement("div")
		progressBar.classList.add("progress-bar")
		progressBar.setAttribute("title", "Context window utilization")
		progressBar.style.display = "block" // Now always visible

		// Full thread/history bar (background layer)
		const progressBarFullHistory = document.createElement("div")
		progressBarFullHistory.classList.add("progress-bar-full-history")
		progressBar.appendChild(progressBarFullHistory)

		// Active window/message bar (foreground layer)
		const progressBarInner = document.createElement("div")
		progressBarInner.classList.add("progress-bar-inner")
		progressBar.appendChild(progressBarInner)
		return progressBar;
	}

	_showPrefillProgress(responseBlock, pct, progressData) {
		let container = responseBlock.querySelector('.prefill-progress-container');
		if (!container) {
			container = document.createElement('div');
			container.className = 'prefill-progress-container';
			container.innerHTML = `
				<div class="prefill-progress-header">
					<ui-icon class="prefill-progress-icon">sync</ui-icon>
					<span class="prefill-progress-title">Context prefill processing...</span>
					<span class="prefill-progress-percent">0%</span>
					<span class="prefill-progress-details">0 / 0 tokens</span>
				</div>
				<div class="prefill-progress-bar">
					<div class="prefill-progress-fill" style="width: 0%;"></div>
				</div>
			`;
			responseBlock.appendChild(container);
		}

		const fill = container.querySelector('.prefill-progress-fill');
		const percent = container.querySelector('.prefill-progress-percent');
		const details = container.querySelector('.prefill-progress-details');

		if (fill) fill.style.width = `${pct}%`;
		if (percent) percent.textContent = `${pct}%`;
		if (details) {
			const processed = progressData.processed || 0;
			const total = progressData.total || 0;
			const cache = progressData.cache || 0;
			if (cache > 0) {
				details.textContent = `${processed} / ${total} tokens (cached: ${cache})`;
			} else {
				details.textContent = `${processed} / ${total} tokens`;
			}
		}

		// Ensure we auto-scroll if autoscroll is enabled
		if (this._autoscrollEnabled && this.conversationArea) {
			this.scrollToBottom(true);
		}
	}

	_createUndulatingGlow() {
		const container = document.createElement('div');
		container.classList.add('undulating-glow-container');
		if (!this.glowAnimationEnabled) {
			container.classList.add('glow-disabled');
		}

		const canvas = document.createElement('div');
		canvas.classList.add('undulating-glow-canvas');

		const blobs = [];
		for (let i = 1; i <= 8; i++) {
			const blob = document.createElement('div');
			blob.classList.add('glow-blob', `glow-blob-${i}`);
			blobs.push(blob);
		}

		container.append(canvas, ...blobs);
		return container;
	}

	_startGlow(sessionId) {
		const targetId = sessionId || this.activeSession?.activeSubAgentSessionId || this.activeSessionId;
		if (targetId) {
			this.glowingSessions.add(targetId);
		}

		if (!this.glowAnimationEnabled) return;

		if (this.isSessionViewed(targetId)) {
			if (this.undulatingGlow) {
				this.undulatingGlow.classList.add('active');
			}
			if (this.conversationArea) {
				const shouldScroll = this._shouldAutoScroll();
				this.conversationArea.classList.add('glow-active');
				if (shouldScroll) {
					this.scrollToBottom(true);
				}
			}
		}
	}

	_stopGlow(sessionId) {
		const targetId = sessionId || this.activeSession?.activeSubAgentSessionId || this.activeSessionId;
		if (targetId) {
			this.glowingSessions.delete(targetId);
		}

		const viewedSessionId = this.activeSession?.activeSubAgentSessionId || this.activeSessionId;
		if (!viewedSessionId || !this.glowingSessions.has(viewedSessionId)) {
			if (this.undulatingGlow) {
				this.undulatingGlow.classList.remove('active');
			}
			if (this.conversationArea) {
				this.conversationArea.classList.remove('glow-active');
			}
		}
	}

	_updateGlowForViewedSession() {
		const viewedSessionId = this.activeSession?.activeSubAgentSessionId || this.activeSessionId;
		if (this.glowAnimationEnabled && viewedSessionId && this.glowingSessions.has(viewedSessionId)) {
			if (this.undulatingGlow) {
				this.undulatingGlow.classList.add('active');
			}
			if (this.conversationArea) {
				this.conversationArea.classList.add('glow-active');
			}
		} else {
			if (this.undulatingGlow) {
				this.undulatingGlow.classList.remove('active');
			}
			if (this.conversationArea) {
				this.conversationArea.classList.remove('glow-active');
			}
		}
	}

	/**
	 * Creates a new spinner element wrapped in a container for centering.
	 * @returns {HTMLElement} The spinner container element.
	 */
	_createSpinner() {
		const spinnerContainer = document.createElement('div');
		spinnerContainer.classList.add('spinner-container');
		const spinner = document.createElement('div');
		spinner.classList.add('loading-spinner');
		spinnerContainer.append(spinner);
		return spinnerContainer;
	}

	_createPromptContainer() {
		const promptContainer = new Block()
		promptContainer.classList.add("prompt-container")

		this.imageBar = new ImageBar()
		this.imageBar.addEventListener('image-remove-request', (e) => {
			const imageId = e.detail.imageId;
			this.pendingImages = this.pendingImages.filter(img => img.id !== imageId);
			this.imageBar.remove(imageId);
		});

		this.promptArea = this._createPromptArea()

		const buttonContainer = new Block()
		buttonContainer.classList.add("button-container");
		
		this.artifactsButton = new Button("Settings & Artifacts");
		this.artifactsButton.setIcon("playlist_add_check");
		this.artifactsButton.className = "artifacts-tab-btn theme-button secondary";
		this.artifactsButton.title = "Open Session Settings & Artifacts";
		this.artifactsButton.onclick = () => {
			if (window.ui?.openPlanAndTaskList) {
				window.ui.openPlanAndTaskList();
			}
		};

		this.aiInfoDisplay = document.createElement("select");
		this.aiInfoDisplay.classList.add("ai-info-display", "ai-provider-select");
		this.aiInfoDisplay.addEventListener('change', (e) => {
			this.switchConnection(e.target.value);
		});

		this.thinkingBudgetSelect = document.createElement("select");
		this.thinkingBudgetSelect.classList.add("ai-thinking-select", "ai-provider-select");
		this.thinkingBudgetSelect.setAttribute("title", "Session Thinking Budget Override");
		const thinkingOptions = [
			{ value: "auto", label: "Think: Auto" },
			{ value: "off", label: "Think: Off" },
			{ value: "low", label: "Think: Low" },
			{ value: "medium", label: "Think: Med" },
			{ value: "high", label: "Think: High" },
			{ value: "unlimited", label: "Think: Max" }
		];
		thinkingOptions.forEach(opt => {
			const optionEl = document.createElement("option");
			optionEl.value = opt.value;
			optionEl.textContent = opt.label;
			this.thinkingBudgetSelect.appendChild(optionEl);
		});
		this.thinkingBudgetSelect.addEventListener('change', async (e) => {
			if (!this.activeSession) return;
			const val = e.target.value;
			this.activeSession.thinkingLevel = val;
			await workspaceClient.setSession(this.activeSession.id, this.activeSession);
			this._updateAIInfoDisplay();
			// Relay the thinking-level change to remote clients (mirrors switchConnection).
			document.dispatchEvent(new CustomEvent("session-settings-changed", {
				detail: { session: this.activeSession }
			}));
		});

		buttonContainer.append(this.artifactsButton);
		buttonContainer.append(this.aiInfoDisplay); // Element is created, but content will be set by _updateAIInfoDisplay()
		buttonContainer.append(this.thinkingBudgetSelect);
		buttonContainer.append(this.condensedViewButton); // Add condensed vs detailed toggle
		buttonContainer.append(this.rawViewButton); // Add raw view button
		buttonContainer.append(this.glowAnimationButton); // Add glow animation toggle
		buttonContainer.append(this.settingsButton);
		this.stopButton = new Button("Stop");
		this.stopButton.setIcon("stop");
		this.stopButton.className = "agentic-stop-btn theme-button error";
		this.stopButton.onclick = () => this.stopAgent();

		const spacer = document.createElement("div");
		buttonContainer.append(spacer)
		buttonContainer.append(this.stopButton)
		
		if (this.submitButton) {
			buttonContainer.append(this.submitButton)
		}

		promptContainer.append(this.imageBar)
		promptContainer.append(this.promptArea)
		promptContainer.append(buttonContainer)

		// Drag & drop image support
		promptContainer.addEventListener('dragover', (e) => {
			e.preventDefault();
			e.stopPropagation();
			promptContainer.classList.add('drag-over');
		});
		promptContainer.addEventListener('dragleave', (e) => {
			e.preventDefault();
			e.stopPropagation();
			promptContainer.classList.remove('drag-over');
		});
		promptContainer.addEventListener('drop', (e) => {
			e.preventDefault();
			e.stopPropagation();
			promptContainer.classList.remove('drag-over');
			if (e.dataTransfer && e.dataTransfer.files.length > 0) {
				this._handleImageFiles(e.dataTransfer.files);
			}
		});

		// Clipboard paste image support
		promptContainer.addEventListener('paste', (e) => {
			const items = e.clipboardData?.items;
			if (!items) return;
			const imageFiles = [];
			for (const item of items) {
				if (item.type.startsWith('image/')) {
					const file = item.getAsFile();
					if (file) imageFiles.push(file);
				}
			}
			if (imageFiles.length > 0) {
				e.preventDefault();
				this._handleImageFiles(imageFiles);
			}
		});

		return promptContainer
	}

	_handleImageFiles(fileList) {
		const MAX_IMAGES = 10;
		const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10 MB

		const imageFiles = Array.from(fileList).filter(f => f.type.startsWith('image/'));
		if (imageFiles.length === 0) return;

		// Warn if active AI doesn't support vision
		const activeAI = this.ai;
		if (activeAI && !activeAI.supportsVision) {
			window.modal?.toast?.('Current AI does not support vision. Images will be cached but not sent.');
		}

		for (const file of imageFiles) {
			if (this.pendingImages.length >= MAX_IMAGES) {
				window.modal?.toast?.(`Maximum ${MAX_IMAGES} images allowed.`);
				break;
			}
			if (file.size > MAX_IMAGE_SIZE) {
				window.modal?.toast?.(`"${file.name}" exceeds 10 MB limit.`);
				continue;
			}
			const reader = new FileReader();
			reader.onload = () => {
				const dataUrl = reader.result;
				const commaIdx = dataUrl.indexOf(',');
				const base64Data = dataUrl.substring(commaIdx + 1);
				const image = {
					id: crypto.randomUUID(),
					name: file.name || 'image',
					data: base64Data,
					mimeType: file.type,
					dataUrl
				};
				this.pendingImages.push(image);
				this.imageBar.add(image);
			};
			reader.readAsDataURL(file);
		}
	}

	_createPromptArea() {
		// This now creates the container for the ACE editor.
		const promptAreaContainer = document.createElement("div")
		promptAreaContainer.classList.add("prompt-area")
		promptAreaContainer.setAttribute("id", "ai-prompt-editor-container")
		
		// Create the overlay element (sibling to ACE editor, uses pointer-events: none)
		this.placeholderOverlay = new Block("Tell Cadence what you want to do... (tip: @tag a file)")
		this.placeholderOverlay.classList.add("prompt-placeholder-overlay")
		this.placeholderOverlay.style.justifyContent = "center"
		this.placeholderOverlay.style.fontSize = "var(--font-size-sm)"
		this.placeholderOverlay.style.color = "var(--text-color)"
		this.placeholderOverlay.style.opacity = "0.33"
		this.placeholderOverlay.style.zIndex = "10"
		
		
		setTimeout(()=>{
			promptAreaContainer.parentElement.append(this.placeholderOverlay)
		},50)
		
		// The editor instance is created and configured in _initPromptEditor
		return promptAreaContainer;
	}

	// NEW METHOD: Initialize the ACE editor for the prompt area
	_initPromptEditor() {
		if (!window.ace || !this.promptArea) return; // Ensure ACE and container are ready

		this.promptEditor = ace.edit(this.promptArea);
		this._updatePromptAreaPlaceholder();
		this.promptEditor.id = "ai-prompt-editor"
		// "ai-prompt" is a markdown mode variant (app/ace/mode-ai-prompt.js) that
		// adds an "at.mention" token so @tag references render as chips.
		//
		// The markdown mode is NOT bundled into ace.js — it lives in
		// ace/mode-markdown.js and is only fetched on demand. Our mode's
		// factory does `require("./markdown").Mode` at the top, so if the
		// markdown bundle isn't loaded by the time our mode factory runs,
		// it throws and the mode never registers (editor silently falls
		// back to text mode, @tags render as plain text). Pre-load the
		// markdown bundle first; its `ace.define` calls register the
		// markdown mode + all transitive deps, after which our mode's
		// synchronous `require("./markdown")` resolves correctly.
		ace.config.loadModule("ace/mode/markdown", () => {
			this.promptEditor.session.setMode("ace/mode/ai-prompt");
		});
		this.promptEditor.setOptions(promptEditorSettings)
		this.promptEditor.renderer.setScrollMargin(4, 4, 4, 4);

		// Sync theme and keybindings with the main editor
		if (window.editors && window.editors.length > 0) {
			const mainEditor = window.editors[0];
			this.promptEditor.setTheme(mainEditor.getTheme());
			// disabled this, we actually don't want to sync the keyboard handler
			// this.promptEditor.setKeyboardHandler(mainEditor.getKeyboardHandler());
			if (!window.editors.includes(this.promptEditor)) {
				window.editors.push(this.promptEditor);
			}
		}

		// NEW: Remove default conflicting keybindings before adding our own.
		this.promptEditor.on("ready", () => {
			console.log("removing some default commands")
			this.promptEditor.commands.removeCommand('movelinesup');
			this.promptEditor.commands.removeCommand('movelinesdown');
		})

		this.promptEditor.commands.addCommand({
			name: "submitPrompt",
			bindKey: { win: "Ctrl+Enter", mac: "Ctrl+Enter|Command+Enter" },
			exec: () => this.generate(),
		});

		this.promptEditor.commands.addCommand({
			name: "promptHistoryUp",
			bindKey: { win: "Alt-Up", mac: "Alt-Up" },
			exec: () => {
				if (this.activeSession?.promptHistory?.length > 0) {
					// If we are at the "new prompt" line, save the current input before navigating up.
					if (this.promptIndex === this.activeSession.promptHistory.length) {
						this._unsentPromptBuffer = this.promptEditor.getValue();
					}
					this.promptIndex = Math.max(0, this.promptIndex - 1);
					this.promptEditor.setValue(this.activeSession.promptHistory[this.promptIndex] || "", -1);
				}
			},
		});

		this.promptEditor.commands.addCommand({
			name: "promptHistoryDown",
			bindKey: { win: "Alt-Down", mac: "Alt-Down" },
			exec: () => {
				if (this.activeSession?.promptHistory?.length > 0) {
					this.promptIndex = Math.min(this.activeSession.promptHistory.length, this.promptIndex + 1);
					// If we navigate to the end, restore the unsent buffer; otherwise, use history.
					const prompt = this.promptIndex === this.activeSession.promptHistory.length
						? (this._unsentPromptBuffer || "")
						: this.activeSession.promptHistory[this.promptIndex];
					this.promptEditor.setValue(prompt || "", -1);
				}
			},
		});

		// ALT+H: Open the "View History Summary" (compacted history) preview for the
		// active session. Bound to the prompt editor (like the Alt+Up/Down prompt
		// history commands above) so it only fires while the AI prompt editor has
		// focus — matching the session context menu's "preview" action.
		this.promptEditor.commands.addCommand({
			name: "ai:preview-history",
			bindKey: { win: "Alt+H", mac: "Alt+H" },
			exec: () => this._previewActiveSessionHistory(),
		});

		// Whole-chip deletion for @tag chips. The completer above emits @tags
		// like @app/js/file.mjs or @file.mjs#Symbol; the ai-prompt mode renders
		// them as chips (ace_at.ace_mention). These commands make Backspace /
		// Delete remove the entire chip atomically when the cursor is touching
		// it (at its end for Backspace, at its start for Delete, or anywhere
		// inside). When the cursor isn't on a chip we return undefined so ACE
		// falls through to its normal Backspace/Delete behaviour (our commands
		// are registered last, so they take precedence and can decline).
		const chipTokenRe = () => /@[\w\-./#]+/g;
		const findChipSpan = (line, cursorCol, side) => {
			const re = chipTokenRe();
			let m;
			while ((m = re.exec(line)) !== null) {
				const start = m.index;
				const end = start + m[0].length;
				// "left"  = Backspace: cursor at the end or inside the chip.
				// "right" = Delete:    cursor at the start or inside the chip.
				const hit = side === "left"
					? (cursorCol === end || (start < cursorCol && cursorCol < end))
					: (cursorCol === start || (start < cursorCol && cursorCol < end));
				if (hit) return [start, end];
			}
			return null;
		};
		// this.promptEditor.commands.addCommand({
		// 	name: "deleteAtChipBackspace",
		// 	bindKey: { win: "Backspace", mac: "Backspace" },
		// 	exec: (editor) => {
		// 		const cursor = editor.getCursorPosition();
		// 		const span = findChipSpan(editor.session.getLine(cursor.row), cursor.column, "left");
		// 		if (span) editor.session.remove(new ace.Range(cursor.row, span[0], cursor.row, span[1]));
		// 	},
		// });
		// this.promptEditor.commands.addCommand({
		// 	name: "deleteAtChipDelete",
		// 	bindKey: { win: "Delete", mac: "Delete" },
		// 	exec: (editor) => {
		// 		const cursor = editor.getCursorPosition();
		// 		const span = findChipSpan(editor.session.getLine(cursor.row), cursor.column, "right");
		// 		if (span) editor.session.remove(new ace.Range(cursor.row, span[0], cursor.row, span[1]));
		// 	},
		// });

		this.promptEditor.on("change", () => this._resizePromptArea());
		this.promptEditor.resize(); // Perform initial resize
	}

	// NEW METHOD: Encapsulates prompt area resizing logic
	_resizePromptArea() {
		if (this.promptEditor) {
			// ACE's auto-resize is handled by minLines/maxLines options.
			// We just need to call resize() to trigger it.
			this.promptEditor.resize();
			// --- Custom & EXCLUSIVE Autocompleter for @file context ---
			const langTools = ace.require("ace/ext/language_tools");
			const fileContextCompleter = {
				// This regex tells ACE what constitutes a "word" for this completer.
				// It will activate on '@' and replace the whole token.
				identifierRegexps: [/@[\w.#\-]*/],
				getCompletions: async (editor, session, pos, prefix, callback) => {
					// Only activate this completer for our AI prompt editor
					if (editor.id !== "ai-prompt-editor") {
						return callback(null, []);
					}
					// Check if the cursor is inside an @-word
					const line = session.getLine(pos.row).substring(0, pos.column);
					const match = line.match(/@(\S*)$/);
					if (!match) {
						// No @-word found, so we provide no completions.
						return callback(null, []);
					}
					
					const searchTerm = match[1];

					// Scope file & symbol completions to the current session's effective
					// workspace roots. With no pinned roots this is the full workspace
					// (current behavior); with pinned roots it is the pinned subset.
					const effectiveRoots = this.getEffectiveWorkspaceFolders(this.activeSession) || [];

					// Handle Symbol Lookup (@file.js#symbol)
					// 1. Handle Skill Lookup (@skill...)
					if (searchTerm.startsWith('skill')) {
						const skillQuery = searchTerm.substring(5);
						const allSkills = await this._loadAllParsedSkills(this.activeSession);
						const skillCompletions = allSkills
							.filter(s => s.name.toLowerCase().includes(skillQuery.toLowerCase()))
							.map(s => ({
								caption: s.name,
								value: `@skill ${s.name}`,
								meta: "Skill"
							}));
						callback(null, skillCompletions);
						return;
					}

					// 2. Handle Symbol Lookup (@file.js#symbol)
					if (searchTerm.includes('#')) {
						const parts = searchTerm.split('#');
						const fileFilter = parts[0];
						const symbolQuery = parts[1];
						
						window.conduit.wsSearchSymbols(symbolQuery).then(results => {
							if (!results || !results.data) return callback(null, []);
							let filtered = results.data;
							if (fileFilter) {
								filtered = filtered.filter(s => s.filePath.toLowerCase().includes(fileFilter.toLowerCase()));
							}
							// Scope to the session's effective roots. Symbol filePaths come from the Go
							// indexer as ABSOLUTE paths (e.g. /home/user/repo/dev.jakbox.cadence/foo.go)
							// while effectiveRoots are RELATIVE to the file-API root (e.g.
							// repo/dev.jakbox.cadence). Because the relative root is always a suffix of
							// the absolute path, a symbol is under a root iff its absolute path contains
							// the root as a slash-bounded segment: "/<root>/". Padding both ends with '/'
							// gives the boundary for free. A no-op when effectiveRoots is empty.
							if (effectiveRoots.length > 0) {
								const normRoots = effectiveRoots
									.map(r => String(r).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, ''))
									.filter(r => r.length > 0);
								if (normRoots.length > 0) {
									filtered = filtered.filter(s => {
										const path = String(s.filePath || '').replace(/\\/g, '/');
										const padded = `/${path}/`;
										return normRoots.some(root => padded.includes(`/${root}/`));
									});
								}
							}
							const completions = filtered.map(sym => ({
								caption: `${sym.name} (${sym.type}) - ${sym.filePath.split('/').pop()}`,
								// Insert a short path (relative to the effective root) so the
								// expanded @-mention stays easy to read and for the agent to match.
								value: `${this._shortDisplayPath(sym.filePath, effectiveRoots)}#${sym.name}`,
								meta: "Symbol"
							}));
							callback(null, completions);
						}).catch(() => callback(null, []));
						return;
					}

					// Scope file completions to the session's effective roots (no-op when empty).
					const fileResults = effectiveRoots.length > 0
						? window.ui.fileList.find(searchTerm, 20, effectiveRoots)
						: window.ui.fileList.find(searchTerm, 20);
					const fileCompletions = fileResults.map(item => ({
						caption: item.name,
						// Insert a short display path (relative to the effective root; when
						// multiple roots are effective, prefixed with the root's basename)
						// so the expanded @-mention stays short and easy for the agent to match.
						value: this._shortDisplayPath(item.path, effectiveRoots),
						meta: "File Context"
					}));
					// 2. Define and filter our default static options.
					const defaultContextOptions = [
						{ value: 'open', caption: '@open', meta: 'All open files' },
						{ value: 'code', caption: '@code', meta: 'Current file/selection' }
					];
					const filteredDefaults = defaultContextOptions.filter(opt =>
						opt.caption.startsWith(`@${searchTerm}`)
					);

					// 3. Combine the static options and the file results.
					const allCompletions = [...filteredDefaults, ...fileCompletions];
					callback(null, allCompletions);
				}
			};
			// By setting the completers array directly on the editor instance,
			// we prevent the default ACE completers (keywords, snippets) from running.
			this.promptEditor.completers = [fileContextCompleter];
		}
	}

	_onPromptEditorFocus() {
		this.placeholderOverlay.hide()
	}
	
	_onPromptEditorBlur() {
		if(this.promptEditor.session.getValue()!=="") {
			this.placeholderOverlay.hide()
		} else {
			this.placeholderOverlay.show()
		}
	}
	
	_onPromptEditorChange() {
		if(this.promptEditor.session.getValue()!=="") {
			this.placeholderOverlay.hide()
		} else {
			this.placeholderOverlay.show()
		}
	}

	// NEW METHOD: Updates the prompt area placeholder text based on AI configuration
	_updatePromptAreaPlaceholder() {
		if (!this.promptEditor) return;

		if (this.ai && this.ai.isConfigured()) {
			this.promptEditor.setReadOnly(false);
			if (this.agentMode) {
				this.placeholderOverlay.innerText = "Tell Cadence what you want to do ... (use @ to tag files)"
			} else {
				this.placeholderOverlay.innerText = "Ask Cadence a question"
			}

			if(this.promptEditor.bound) return
			// Add listeners when AI is configured and editor is usable
			if (this.ai && this.ai.isConfigured()) {
				this.promptEditor.on("focus", () => this._onPromptEditorFocus());
				this.promptEditor.on("blur", () => this._onPromptEditorBlur());
				this.promptEditor.on("change", () => this._onPromptEditorChange());
			} else {
				this.promptEditor.removeListener("focus", this._onPromptEditorFocus);
				this.promptEditor.removeListener("blur", this._onPromptEditorBlur);
				this.promptEditor.removeListener("change", this._onPromptEditorChange);
			}
		} else {
			this.promptEditor.setReadOnly(true);
			this.promptEditor.removeListener("focus", this._onPromptEditorFocus);
			this.promptEditor.removeListener("blur", this._onPromptEditorBlur);
			this.promptEditor.removeListener("change", this._onPromptEditorChange);
			this.placeholderOverlay.innerText =  "AI is not configured. Go to Settings (gear icon) to set up a provider."
		}
	}

	_createSubmitButton() {
		this.submitButton = new Button("Send");
		this.submitButton.setIcon("send");
		this.submitButton.classList.add("submit-button", "theme-button");
		this.submitButton.on("click", () => this.generate());
		this._setButtonsDisabledState(this._isProcessing); // Initial state
		return this.submitButton;
	}

	/**
	 * NEW METHOD: Creates the UI element for displaying context currency warnings.
	 */
	_createContextStaleNoticeElement() {
		const noticeBlock = new Block();
		// This notice is now an inline chat message. It reuses system-message styling
		// and removes the old 'notice-bar' class to avoid CSS conflicts.
		noticeBlock.classList.add("system-message-block", "context-stale-notice");
		noticeBlock.innerHTML = `
			<span class="message"></span>
			<div class="button-group">
				<button class="update-button theme-button">Update Context</button>
				<button class="keep-old-button theme-button">Keep Old</button>
				<button class="cancel-button">Cancel</button>
			</div>
		`;

		noticeBlock.querySelector(".update-button").addEventListener("click", () => {
			if (this._contextStaleResolve) {
				this._contextStaleResolve(true); // User chose to update
				this._hideContextStaleNotice();
			}
		});

		noticeBlock.querySelector(".keep-old-button").addEventListener("click", () => {
			if (this._contextStaleResolve) {
				this._contextStaleResolve(false); // User chose to keep old
				this._hideContextStaleNotice();
			}
		});
		noticeBlock.querySelector(".cancel-button").addEventListener("click", () => {
			if (this._contextStaleResolve) {
				this._contextStaleResolve('cancel'); // User chose to cancel
				this._hideContextStaleNotice();
			}
		});
		return noticeBlock;
	}

	// NEW: Create the background element for when the chat is empty
	_createEmptyStateElement() {
		const el = document.createElement('div');
		el.className = 'ai-background-element';
		el.innerHTML = `
			<ui-icon icon="developer_board" style="font-size: 48px; opacity: 0.5;">developer_board</ui-icon>
			<div class="caption">AI Assistant Ready<br/>Type a prompt to begin.</div>
		`;
		el.style.display = 'none'; // Initially hidden
		return el;
	}

	_showContextStaleNotice(message) {
		this.contextStaleNotice = this._createContextStaleNoticeElement();
		const messageElement = this.contextStaleNotice.querySelector(".message");
		const updateButton = this.contextStaleNotice.querySelector(".update-button");

		messageElement.innerHTML = this.md.render(message);
		this.conversationArea.append(this.contextStaleNotice);

		// Focus the update button so the user can just press Enter to accept the update.
		// A slight delay ensures the element is fully rendered and focusable.
		setTimeout(() => updateButton.focus(), 100);
	}

	get _isProcessing() {
		return this.activeSessionId
			? (this.runningSessions.has(this.activeSessionId) || !!this.sessionsManager?.externalRunningSessions?.has(this.activeSessionId))
			: false;
	}

	set _isProcessing(value) {
		if (this.activeSessionId) {
			this.setSessionProcessing(this.activeSessionId, value);
		}
	}

	setSessionProcessing(sessionId, processing, type = 'chat', controller = null, session = null) {
		if (!sessionId) return;
		if (processing) {
			if (!this.runningSessions.has(sessionId)) {
				this.runningSessions.set(sessionId, { type, controller, session: session || (this.activeSessionId === sessionId ? this.activeSession : null) });
			}
			this._updateTabStatus(sessionId, "running");
			this.sessionsManager?._broadcast('session_processing_start', { sessionId, type });
		} else {
			this.runningSessions.delete(sessionId);
			this._updateTabStatus(sessionId, "completed");
			this.sessionsManager?._broadcast('session_processing_stop', { sessionId });
		}
		this._setButtonsDisabledState(this._isProcessing);
	}

	_updateSessionSandboxBadge(sessionId) {
		if (!this.sessionTabBar) return;
		const tab = this.sessionTabBar.tabs.find(t => t.config.id === sessionId);
		if (!tab) return;

		// Remove any existing badge (idempotent re-render)
		const existing = tab.querySelector(".ai-sandbox-badge");
		if (existing) existing.remove();
		tab.classList.remove("ai-sandbox-enabled");

		// The bronze badge + tab theme only render when the session has
		// *explicitly* enabled sandboxed commands (sandboxCommands === true).
		// In the off and inherit states the tab loses the bronze theme. No
		// fetch: only render for sessions we hold in memory.
		const session = sessionId === this.sessionsManager?.activeSessionId
			? this.sessionsManager.activeSession
			: this.runningSessions.get(sessionId)?.instance?.session;
		if (!session || session.sandboxCommands !== true) return;

		const owners = Array.isArray(session.sandboxOwners) ? session.sandboxOwners : [];
		const ownerList = owners.length > 0 ? owners.join(", ") : "you";
		const shared = session.sandboxShared === true;
		// The live sandbox instance id may not exist yet (enabled but no
		// sandboxed run_command has attached one), so keep it optional.
		const shortId = session.sandboxId ? (session.sandboxId.length > 8 ? session.sandboxId.slice(0, 8) : session.sandboxId) : "";
		const badge = document.createElement("span");
		badge.className = "ai-sandbox-badge";
		const lockIcon = document.createElement("ui-icon");
		lockIcon.textContent = "lock";
		badge.append(lockIcon);
		badge.title = (session.sandboxId ? `Sandbox ${session.sandboxId} (${shortId})${shared ? " [shared]" : ""}\n` : "") + `Co-owners: ${ownerList}\nClick to open a terminal in this sandbox.`;
		badge.addEventListener("click", (e) => {
			e.stopPropagation();
			window.terminalManager?.openTerminalInAgentSandbox(sessionId);
		});
		tab.append(badge);
		tab.classList.add("ai-sandbox-enabled");
	}

	/**
	 * Populates the AI session tab's right-click menu with the per-session
	 * capability overrides (run_command / sandbox / sub-agents / planning mode).
	 * Each toggle item keeps its capability icon static and carries a slider in
	 * the keyTag slot: the knob reflects the effective value (on = the capability
	 * resolves ON, inheriting the global default when the field is unset) and the
	 * item is dimmed when the field is unset (inherited from global). The "Open
	 * Terminal" item is relabeled to "Open Sandbox Terminal" when the session has
	 * a live shared sandbox (or its sandbox policy is enabled), so the click
	 * handler can join it.
	 * @param {HTMLElement} tab - The ui-tab-item the context menu was opened on.
	 */
	async _refreshAiContextMenu(tab) {
		const menu = document.getElementById("ai_tab_context");
		if (!menu || !tab) return;
		const sessionId = tab.config?.id;
		const session = sessionId
			? await this.sessionsManager._getResolvedSession(sessionId)
			: null;

		// Effective values (unset = inherit global default).
		const effRunCommand = session ? (session.allowRunCommand !== false) : true;
		const effSandbox = session ? (session.sandboxCommands !== false && this.config?.defaultSandboxCommands !== false) : true;
		const effNet = session ? (session.sandboxNet ?? (this.config?.defaultSandboxNet === true)) : (this.config?.defaultSandboxNet === true);
		const effSubAgents = session ? (session.allowSubAgents !== false) : true;
		const effPlanning = session ? (session.planningMode ?? (this.config?.defaultPlanningMode ?? true)) : true;

		// Toggle items: command -> [effective value, session field (undefined = inherit)]
		const toggles = {
			"toggle_run_command": [effRunCommand, session?.allowRunCommand],
			"toggle_sandbox": [effSandbox, session?.sandboxCommands],
			"toggle_net": [effNet, session?.sandboxNet],
			"toggle_subagents": [effSubAgents, session?.allowSubAgents],
			"toggle_planning": [effPlanning, session?.planningMode],
		};

		for (const item of menu.querySelectorAll("ui-menu-item[command]")) {
			const command = item.getAttribute("command");
			const toggle = toggles[command];
			if (!toggle) continue;
			const [effective, field] = toggle;
			const inherited = field === undefined;
			// Capability icon stays static (terminal/shield/hub/flag) for visual
			// tracking — it no longer swaps to a "done" tick.
			const iconEl = item._icon;
			if (iconEl) {
				iconEl.innerHTML = item.getAttribute("icon") || "";
			}
			// The slider is the state indicator: knob position = effective value
			// (what actually resolves, inheriting the global default when the
			// field is unset); dimness = whether the session has an explicit
			// override or is inheriting the global default.
			const input = item._tag ? item._tag.querySelector("input.menu-capability-toggle") : null;
			if (input) input.checked = effective;
			item.classList.toggle("menu-inherited", inherited);
		}

		// Terminal item: "Open Sandbox Terminal" only when the session has a live
		// shared sandbox instance; otherwise "Open Terminal Here" (unsandboxed).
		const terminalItem = menu.querySelector('ui-menu-item[command="terminal"]');
		if (terminalItem) {
			const live = !!session?.sandboxId && session.sandboxCommands !== false;
			this._setMenuItemLabel(terminalItem, live ? "Open Sandbox Terminal" : "Open Terminal Here");
			terminalItem.title = live
				? "Open a terminal joined to this session's shared sandbox"
				: "Open an unsandboxed terminal at this session's root";
		}
	}

	/**
	 * Sets a ui-menu-item's label. Static menu items render their label as a raw
	 * text node (the _text Inline stays empty), so update the text node in place.
	 * Falls back to the _text element when no raw text label is present.
	 * @param {HTMLElement} item - The ui-menu-item to relabel.
	 * @param {string} label - New label text.
	 */
	_setMenuItemLabel(item, label) {
		for (const child of item.childNodes) {
			if (child.nodeType === Node.TEXT_NODE && child.textContent.trim()) {
				child.textContent = label;
				return;
			}
		}
		if (item._text) {
			item._text.innerHTML = label;
			if (!item.contains(item._text)) {
				item.insertBefore(item._text, item._tag || null);
			}
		}
	}

	/**
	 * Sandbox-aware "Open Terminal" action from the session tab menu: resolves the
	 * session the same way the menu label does (so label and action can't
	 * disagree), joins the session's live shared sandbox when it has one (or its
	 * sandbox policy is on), otherwise opens a plain unsandboxed terminal at the
	 * session's root.
	 * @param {string} sessionId - Target session id.
	 */
	async _openSandboxAwareTerminal(sessionId) {
		const session = await this.sessionsManager._getResolvedSession(sessionId);
		// Join the session's live shared sandbox only when it actually exists;
		// a policy-enabled but never-attached sandbox has no instance to join.
		const sandboxTerminal = !!session?.sandboxId && session.sandboxCommands !== false;
		if (sandboxTerminal) {
			window.terminalManager?.openTerminalInAgentSandbox(sessionId);
		} else {
			this._openTerminalForSession(sessionId);
		}
	}

	/**
	 * Flips a per-session capability override from the right-click menu and persists
	 * it. When the toggled session is the active one, the manager-level mirrors
	 * (planningMode / allowRunCommand + their localStorage keys) are kept in sync,
	 * matching the session-artifacts-panel handlers. A cross-tab
	 * `session_updated` broadcast is emitted so the active session tab refreshes.
	 * @param {string} sessionId - Target session id.
	 * @param {string} action - One of toggle_run_command / toggle_sandbox / toggle_net / toggle_subagents / toggle_planning.
	 */
	async _toggleSessionCapability(sessionId, action) {
		const session = await this.sessionsManager._getResolvedSession(sessionId);
		if (!session) return;

		let changed = false;
		if (action === "toggle_run_command") {
			// Two-way flip of the EFFECTIVE value (unset = inherits the global
			// default, treated as on). The slider shows the effective state, so
			// flipping it writes the negated effective value explicitly.
			const eff = session.allowRunCommand !== false;
			session.allowRunCommand = !eff;
			changed = true;
		} else if (action === "toggle_sandbox") {
			// Two-way flip of the EFFECTIVE value: unset = inherit the global
			// defaultSandboxCommands, which is what the slider shows.
			const eff = session.sandboxCommands !== false && this.config?.defaultSandboxCommands !== false;
			session.sandboxCommands = !eff;
			changed = true;
		} else if (action === "toggle_net") {
			// Two-way flip of the EFFECTIVE value: unset = inherit the global
			// defaultSandboxNet (off = air-gapped), which is what the slider shows.
			const eff = session.sandboxNet ?? (this.config?.defaultSandboxNet === true);
			session.sandboxNet = !eff;
			changed = true;
		} else if (action === "toggle_subagents") {
			// Unset inherits the global default (on), so the effective state is
			// "on" and the first flip turns it off explicitly.
			const eff = session.allowSubAgents !== false;
			session.allowSubAgents = !eff;
			changed = true;
		} else if (action === "toggle_planning") {
			// planningMode has no global default: unset = the manager default (on).
			const eff = session.planningMode ?? (this.config?.defaultPlanningMode ?? true);
			session.planningMode = !eff;
			changed = true;
		}
		if (!changed) return;

		const now = Date.now();
		session.lastModified = now;
		const res = await workspaceClient.setSession(sessionId, session);
		if (res) session.lastModified = now; // keep the broadcast's lastModified consistent with the persisted state

		const isActive = this.sessionsManager.activeSessionId === sessionId;
		if (isActive) {
			if (action === "toggle_planning") {
				this.planningMode = session.planningMode;
				localStorage.setItem("aiPlanningMode", String(session.planningMode));
				this._updatePromptAreaPlaceholder();
				this._updateAgentProgressPanel();
			} else if (action === "toggle_run_command") {
				this.allowRunCommand = session.allowRunCommand;
				localStorage.setItem("aiAllowRunCommand", String(session.allowRunCommand));
			}
		}

		// A sandbox-policy flip doesn't drop the live instance id, but re-render the
		// badge to keep its tooltip/state accurate after the persistence round-trip.
		if (action === "toggle_sandbox") {
			this._updateSessionSandboxBadge(sessionId);
		}

		// Notify other tabs (and refresh the active session tab in this tab) so the
		// toggled override is visible immediately.
		const revision = res && res.revision !== undefined ? res.revision : session.revision;
		this.sessionsManager._broadcast('session_updated', {
			sessionId,
			lastModified: now,
			revision,
			name: session.name
		});

		// If the toggled session is the one shown in the Settings & Artifacts view,
		// refresh that panel so its capability checkboxes reflect the new values.
		// The panel is reached via the .plan-tasks-view element (see
		// _updateAgentProgressPanel above); its sourceSession is the session object
		// we just mutated, so re-render the fresh checkbox state for it.
		document.querySelectorAll('.plan-tasks-view').forEach(view => {
			// A panel with no sourceSession yet is targeting the active session.
			const targetId = view.sourceSession ? view.sourceSession.id : this.sessionsManager.activeSessionId;
			if (targetId === sessionId && typeof view.update === "function") {
				// Pass the mutated session explicitly: update()'s fallback target is
				// ui.aiManager.activeSession, which may differ from the toggled one.
				view.update(session);
			}
		});
	}

	_updateTabStatus(sessionId, status) {
		if (!this.sessionTabBar) return;
		const tab = this.sessionTabBar.tabs.find(t => t.config.id === sessionId);
		if (!tab) return;

		tab.classList.remove("tab-status-running", "tab-status-halted", "tab-status-completed", "tab-status-pending-query");

		if (status === "running") {
			tab.classList.add("tab-status-running");
			tab._statusIcon.innerHTML = tab._defaultStatusIcon || "developer_board";
			tab._statusIcon.style.animation = "";
		} else if (status === "pending-query") {
			tab.classList.add("tab-status-pending-query");
			tab._statusIcon.innerHTML = "help";
			tab._statusIcon.style.animation = "";
		} else if (status === "halted") {
			tab.classList.add("tab-status-halted");
			tab._statusIcon.innerHTML = "warning";
			tab._statusIcon.style.animation = "";
		} else if (status === "completed") {
			tab.classList.add("tab-status-completed");
			tab._statusIcon.innerHTML = "check_circle";
			tab._statusIcon.style.animation = "";
		} else {
			tab._statusIcon.innerHTML = tab._defaultStatusIcon || "developer_board";
			tab._statusIcon.style.animation = "";
		}
	}

	async editQueuedPrompt(sessionId, promptId) {
		const session = await workspaceClient.getSession(sessionId);
		if (session && session.promptQueue) {
			const index = session.promptQueue.findIndex(p => p.id === promptId);
			if (index !== -1) {
				const [item] = session.promptQueue.splice(index, 1);
				this.promptEditor.setValue(item.content, -1);
				this._resizePromptArea();
				
				session.lastModified = Date.now();
				await workspaceClient.setSession(sessionId, session);
				if (this.activeSessionId === sessionId) {
					this.activeSession.promptQueue = session.promptQueue;
					this.historyManager.render();
				}
			}
		}
	}

	async deleteQueuedPrompt(sessionId, promptId) {
		const session = await workspaceClient.getSession(sessionId);
		if (session && session.promptQueue) {
			session.promptQueue = session.promptQueue.filter(p => p.id !== promptId);
			session.lastModified = Date.now();
			await workspaceClient.setSession(sessionId, session);
			if (this.activeSessionId === sessionId) {
				this.activeSession.promptQueue = session.promptQueue;
				this.historyManager.render();
			}
		}
	}

	async processNextQueuedPrompt(sessionId) {
		const session = await workspaceClient.getSession(sessionId);
		if (session && session.promptQueue && session.promptQueue.length > 0) {
			const nextPrompt = session.promptQueue.shift();
			session.lastModified = Date.now();
			await workspaceClient.setSession(sessionId, session);
			if (this.activeSessionId === sessionId) {
				this.activeSession.promptQueue = session.promptQueue;
				this.promptEditor.setValue(nextPrompt.content, -1);
				// Restore queued images for the active session
				if (nextPrompt.images && nextPrompt.images.length > 0) {
					this.pendingImages = nextPrompt.images;
					this.imageBar.clear();
					for (const img of nextPrompt.images) {
						img.dataUrl = `data:${img.mimeType};base64,${img.data}`;
						this.imageBar.add(img);
					}
				}
				this.generate();
			} else {
				this.generateBackground(sessionId, nextPrompt.content, nextPrompt.images);
			}
		}
	}

	async generateBackground(sessionId, promptText, images) {
		const session = await workspaceClient.getSession(sessionId);
		if (!session) return;
		
		const connId = session.connectionId || AIConnections.defaultConnectionId;
		const connection = AIConnections.getInstance(connId);
		if (!connection || !connection.isConfigured()) return;

		const { processedPrompt, contextItems } = await connection._getContextualPrompt(
			promptText,
			"chat",
			session.evergreenFiles,
			session.agentMode
		);

		contextItems.forEach(item => {
			const contextMessage = {
				type: "file_context",
				id: item.id,
				filename: item.filename,
				language: item.language,
				content: item.content,
				timestamp: Date.now(),
				mode: session.agentMode ? 'outline' : 'full',
			};
			session.messages.push(contextMessage);
		});

		if (!processedPrompt && !images?.length) return;
		const userMessage = {
			role: "user",
			type: "user",
			content: processedPrompt,
			timestamp: Date.now(),
			id: crypto.randomUUID(),
			tokenCount: connection?.estimateTokens ? connection.estimateTokens(processedPrompt || "") : Math.ceil((processedPrompt || "").length / 3.2)
		};
		if (images && images.length > 0) {
			userMessage.images = images;
		}
			session.messages.push(userMessage);
			session.lastModified = Date.now();
			const setRes = await workspaceClient.setSession(sessionId, session);
			if (setRes && setRes.ok) {
				session.revision = parseInt(setRes.headers.get('X-Session-Revision')) || session.revision;
			}

		// Asynchronously tokenize the user prompt
		this.historyManager.tokenizeMessage(userMessage, session).catch(err => {
			console.warn("[AIManager] Async userMessage tokenization error:", err);
		});

		if (session.agentMode) {
			const agent = new Agent(this, session, connection);
			this.runningSessions.set(sessionId, { type: 'agent', instance: agent });
			this._updateTabStatus(sessionId, "running");
			try {
				await agent.run(userMessage, null);
				this._updateTabStatus(sessionId, "completed");
			} catch (e) {
				this._updateTabStatus(sessionId, "halted");
				console.error("Background Agent Error:", e);
			} finally {
				this.runningSessions.delete(sessionId);
				this._setButtonsDisabledState(this._isProcessing);
				this.processNextQueuedPrompt(sessionId);
			}
		} else {
			const modelMessageId = crypto.randomUUID();
			const responseBlock = this.historyManager.createStreamingBlock(modelMessageId, "model", sessionId);
			this.setSessionProcessing(sessionId, true, 'chat', connection);
			
			const callbacks = {
				onUpdate: (fullResponse, updateData = null) => {
					const toolCalls = updateData?.toolCalls ?? callbacks.toolCalls;
					const thought = updateData?.thought ?? callbacks.thought;
					const isThinking = updateData?.isThinking ?? callbacks.isThinking;
					responseBlock.updateContent(fullResponse, false, toolCalls, thought, isThinking);
					this._notifyRemoteStream(sessionId, modelMessageId, fullResponse, updateData, "update");
				},
				onDone: async (fullResponse) => {
					const modelMessage = { id: modelMessageId, role: "model", type: "model", content: fullResponse, diffStatuses: [], timestamp: Date.now() };
					if (callbacks.thought) {
						modelMessage.thought = callbacks.thought;
					}
					if (callbacks.totalThinkingMs !== undefined) {
						modelMessage.thoughtDurationMs = callbacks.totalThinkingMs;
					}
					session.messages.push(modelMessage);
					session.lastModified = Date.now();
					await workspaceClient.setSession(sessionId, session);
					
					responseBlock.finalize(fullResponse, modelMessage);
					this._notifyRemoteStream(sessionId, modelMessageId, fullResponse, null, "done");
					this.setSessionProcessing(sessionId, false);
					this.processNextQueuedPrompt(sessionId);
				},
				onError: async (err) => {
					const errMessage = { id: modelMessageId, role: "model", type: "error", content: err.message, timestamp: Date.now() };
					session.messages.push(errMessage);
					session.lastModified = Date.now();
					await workspaceClient.setSession(sessionId, session);
					
					responseBlock.finalize(err.message, errMessage);
					this._notifyRemoteStream(sessionId, modelMessageId, err.message, null, "error", err.message);
					this.setSessionProcessing(sessionId, false);
					this.processNextQueuedPrompt(sessionId);
				}
			};

			try {
				const messagesForAI = session.messages.filter(m => m.role === 'user' || m.role === 'model');
				const systemPrompt = await this.getSystemPrompt(session);
				connection.chat(messagesForAI, callbacks, systemPrompt);
			} catch (e) {
				console.error("Background Chat generation failed:", e);
				this.setSessionProcessing(sessionId, false);
			}
		}
	}

	// Helper to disable/enable relevant buttons
	_setButtonsDisabledState(disabled) {
		const isAIConfigured = this.ai && this.ai.isConfigured();

		if (this.submitButton) {
			this.submitButton.disabled = !isAIConfigured;
			// Keep submit button visible at all times so they can queue new prompts
			this.submitButton.style.display = 'flex';
		}

		if (this.stopButton) {
			// Stop button is visible if the current active session is processing
			this.stopButton.style.display = this._isProcessing ? 'flex' : 'none';
		}

		// Also disable all history delete, replay, and edit buttons while processing
		if (this.conversationArea) {
			this.conversationArea.querySelectorAll('.delete-history-button, .replay-history-button, .edit-history-button').forEach(btn => btn.disabled = disabled);
		}

		// Never disable tabs/pointer-events! Keep them interactive.
		if (this.newSessionButton) this.newSessionButton.disabled = false;
		if (this.sessionTabBar) {
			this.sessionTabBar.querySelectorAll('ui-tab-item').forEach(tab => {
				tab.close.style.pointerEvents = '';
				tab.style.pointerEvents = 'auto';
			});
		}

		this._updatePromptAreaPlaceholder(); // Update prompt area disabled state
	}

	/**
	 * Selects the most appropriate connection for a sub-agent based on hint size and parent connection.
	 * Available connections are tested first before matching.
	 * @param {string} hintSize - 'tiny', 'small', or 'medium'.
	 * @param {string} parentConnectionId - The connection ID of the parent session.
	 * @returns {Promise<string>} The selected connection ID.
	 */
	/**
	 * Returns true if the given connection ID is currently in use by a running session (chat or agent).
	 * @param {string} connId
	 * @returns {boolean}
	 */
	_isConnectionBusy(connId) {
		for (const [sessionId, running] of this.runningSessions) {
			let conn = null;
			if (running.type === 'agent' && running.instance) {
				conn = running.instance.connection;
			} else if (running.type === 'chat' && running.controller) {
				conn = running.controller;
			}
			if (conn && conn.connectionId === connId) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Classifies a connection as "paid" when it targets a commercial API provider (Gemini, Claude).
	 * Local/self-hosted providers (Ollama, Llama.cpp) are considered unpaid.
	 * @param {object} conn - A connection config object.
	 * @returns {boolean}
	 */
	_isPaidConnection(conn) {
		return !!conn && (conn.provider === 'gemini' || conn.provider === 'claude');
	}

	/**
	 * Selects a connection for background cycle compaction.
	 *
	 * Paid connections (Gemini, Claude) are NEVER used for summarisation unless no unpaid (local)
	 * connection is configured at all. When at least one unpaid connection exists, the selection is
	 * restricted to unpaid connections: a separate (non-primary), non-busy one is preferred so the
	 * compaction runs in the background without contending with the active prompt. If every unpaid
	 * connection is busy or is the primary connection, an unpaid one is still selected (the task
	 * effectively queues behind the busy work on that connection) rather than falling through to a
	 * paid connection.
	 *
	 * @param {string} primaryConnId - The primary (active) connection ID.
	 * @returns {Promise<string>} The selected connection ID (falls back to primaryConnId when nothing else is available).
	 */
	async _selectCompactionConnection(primaryConnId) {
		try {
			const busy = new Set();
			for (const [sessionId, running] of this.runningSessions) {
				let conn = null;
				if (running.type === 'agent' && running.instance) conn = running.instance.connection;
				else if (running.type === 'chat' && running.controller) conn = running.controller;
				if (conn && conn.connectionId) busy.add(conn.connectionId);
			}
			const configured = AIConnections.getConnections().filter(c => {
				const inst = AIConnections.getInstance(c.id);
				return inst && inst.isConfigured();
			});

			// Unpaid (local) connections are always preferred for summarisation. Paid connections are
			// only considered when no unpaid connection is configured at all.
			const unpaid = configured.filter(c => !this._isPaidConnection(c));
			const pool = unpaid.length > 0 ? unpaid : configured;

			// Exclude the primary connection when a separate one is available (avoids contention with the active prompt).
			let candidates = pool.filter(c => !busy.has(c.id));
			const nonPrimary = candidates.filter(c => c.id !== primaryConnId);
			if (nonPrimary.length > 0) candidates = nonPrimary;

			// If every candidate in the pool is busy or is the primary connection, still select from the
			// pool (the summarisation queues behind the busy work) instead of falling through to a paid one.
			if (candidates.length === 0) candidates = pool;

			if (candidates.length > 0) {
				const withTps = candidates
					.map(c => ({ conn: c, tps: AIConnections.getInstance(c.id).averageTokensPerSec || 0 }))
					.sort((a, b) => b.tps - a.tps);
				const fastest = withTps[0];
				// Only trust the speed ranking when the top candidate has real telemetry; otherwise fall back to size-based selection.
				if (fastest.tps > 0) {
					return fastest.conn.id;
				}
				const sizePick = await this.selectConnectionForSubAgent("medium", primaryConnId);
				// Keep the size-based pick only if it stays within the allowed pool (never a paid one when an unpaid exists).
				if (candidates.some(c => c.id === sizePick)) {
					return sizePick;
				}
				// Otherwise fall back to the fastest pooled candidate (or the first pooled candidate).
				return fastest.conn.id;
			}
		} catch (e) {
			console.warn("[Cycle Summary] Connection selection failed, using primary:", e);
		}
		return primaryConnId;
	}

	/**
	 * Synchronously checks whether a *separate* (non-primary, non-busy) connection is available for background cycle compaction.
	 * Used by generate() to decide whether to take the non-blocking async compaction path (separate connection) or the
	 * awaited path (compaction would contend with the primary connection the new prompt is about to use).
	 * @param {string} primaryConnId - The primary (active) connection ID.
	 * @returns {boolean} True when a separate non-busy configured connection exists.
	 */
	_hasSeparateCompactionConnection(primaryConnId) {
		try {
			const busy = new Set();
			for (const [sessionId, running] of this.runningSessions) {
				let conn = null;
				if (running.type === 'agent' && running.instance) conn = running.instance.connection;
				else if (running.type === 'chat' && running.controller) conn = running.controller;
				if (conn && conn.connectionId) busy.add(conn.connectionId);
			}
			return AIConnections.getConnections().some(c => {
				const inst = AIConnections.getInstance(c.id);
				return inst && inst.isConfigured() && !busy.has(c.id) && c.id !== primaryConnId;
			});
		} catch (e) {
			return false;
		}
	}

	async selectConnectionForSubAgent(hintSize, parentConnectionId) {
		const allConfiguredConnections = AIConnections.getConnections().filter(c => {
			const inst = AIConnections.getInstance(c.id);
			return inst && inst.isConfigured();
		});

		// Test configured connections for availability in parallel
		const testedResults = await Promise.all(
			allConfiguredConnections.map(async (conn) => {
				try {
					await AIConnections.testConnection(conn);
					return { conn, available: true };
				} catch (e) {
					console.warn(`[Connection Selector] Skipping connection '${conn.id}' because availability test failed:`, e.message);
					return { conn, available: false };
				}
			})
		);

		const connections = testedResults
			.filter(r => r.available)
			.map(r => r.conn);

		const isBusy = (connId) => this._isConnectionBusy(connId);

		let nearOrder = [];
		if (hintSize === 'tiny') {
			nearOrder = ['tiny', 'small'];
		} else if (hintSize === 'small') {
			nearOrder = ['small', 'medium', 'tiny'];
		} else if (hintSize === 'medium') {
			nearOrder = ['medium', 'small', 'tiny'];
		} else {
			nearOrder = [hintSize];
		}

		// Step 1: Exact size match, not busy.
		for (const conn of connections) {
			if (conn.size === hintSize && !isBusy(conn.id)) {
				return conn.id;
			}
		}

		// Step 2: Near size match, not busy (in nearOrder, excluding exact).
		const nearCandidatesOnly = nearOrder.filter(size => size !== hintSize);
		for (const size of nearCandidatesOnly) {
			for (const conn of connections) {
				if (conn.size === size && !isBusy(conn.id)) {
					return conn.id;
				}
			}
		}

		// Step 3: Exact size match, busy.
		for (const conn of connections) {
			if (conn.size === hintSize) {
				return conn.id;
			}
		}

		// Step 4: Near size match, busy.
		for (const size of nearCandidatesOnly) {
			for (const conn of connections) {
				if (conn.size === size) {
					return conn.id;
				}
			}
		}

		// Step 5: Reuse the same connection as parent session (regardless of size).
		if (parentConnectionId) {
			const parentConn = AIConnections.getConnection(parentConnectionId);
			if (parentConn) {
				return parentConn.id;
			}
		}

		// Fallback: return first available connection or default
		return connections[0]?.id || parentConnectionId || AIConnections.defaultConnectionId || "default-gemini";
	}

	async switchConnection(connId) {
		if (!this.activeSession) return;
		this.activeSession.connectionId = connId;
		localStorage.setItem("cadence_default_connection_id", connId);
		await workspaceClient.setSession(this.activeSession.id, this.activeSession);

		const conn = AIConnections.getInstance(connId);
		if (conn) {
			try {
				await conn.init();
				this.historyManager.addMessage({
					type: "system_message",
					content: `Connection switched to **${conn.config.model || conn.providerId}** (${conn.connectionId}).`,
					timestamp: Date.now()
				}, false);
			} catch (error) {
				console.error("AIManager: Error initializing connection during switch:", error);
				this.historyManager.addMessage({
					type: "system_message",
					content: `Error switching connection. Check settings. Details: ${error.message}`,
					timestamp: Date.now()
				}, false);
			}
		}

		this._updateAIInfoDisplay();
		this._dispatchContextUpdate("ai_connection_switched");
		document.dispatchEvent(new CustomEvent("session-settings-changed", {
			detail: { session: this.activeSession }
		}));
		if (this.sessionsManager?._broadcast) {
			this.sessionsManager._broadcast('session_updated', {
				sessionId: this.activeSession.id,
				lastModified: this.activeSession.lastModified,
				name: this.activeSession.name,
				connectionId: connId
			});
		}
		this.historyManager.render();
		this._setButtonsDisabledState(this._isProcessing);
		this._updatePromptAreaPlaceholder();
	}

	toggleSettingsPanel() {
		if (window.ui?.openAgentConfig) {
			window.ui.openAgentConfig();
		}
	}

	// Helper method to update progress bar color based on percentage
	_updateProgressBarColor(progressBarInner, percentage) {
		// Remove all color classes first
		progressBarInner.classList.remove("threshold-yellow", "threshold-orange", "threshold-red")

		if (percentage >= 90) {
			progressBarInner.classList.add("threshold-red")
		} else if (percentage >= 80) {
			progressBarInner.classList.add("threshold-orange")
		} else if (percentage >= 66) {
			progressBarInner.classList.add("threshold-yellow")
		}
		// If percentage is below 66, no specific color class is added,
		// and it will default to the original --theme color defined in CSS.
	}

	/**
	 * Centralized method to update context-sensitive UI elements like the progress bar and AI info display.
	 * Centralized update calls this.
	 * @param {object} detail - The event detail object from _dispatchContextUpdate.
	 */
	_updateContextUI(detail) {
		// Update Progress Bar
		if (this.progressBar && this.ai) {
			const { estimatedWindow, estimatedTokensFullHistory, maxContextTokens } = detail
			const progressBarInner = this.progressBar.querySelector(".progress-bar-inner")
			const progressBarFullHistory = this.progressBar.querySelector(".progress-bar-full-history")

			// Only show progress bar if AI is configured, otherwise hide or set to 0
			if (this.ai.isConfigured() && maxContextTokens > 0) {
				this.progressBar.style.display = "block";
				
				// Calculate active window (active message tokens) percentage
				const percentageWindow = Math.min(100, (estimatedWindow / maxContextTokens) * 100)
				progressBarInner.style.width = `${percentageWindow}%`
				this._updateProgressBarColor(progressBarInner, percentageWindow)

				// Calculate full history (whole thread tokens) percentage
				const percentageFull = Math.min(100, (estimatedTokensFullHistory / maxContextTokens) * 100)
				if (progressBarFullHistory) {
					progressBarFullHistory.style.width = `${percentageFull}%`
					this._updateProgressBarColor(progressBarFullHistory, percentageFull)
				}

				this.progressBar.setAttribute(
					"title",
					`Context: Active ${estimatedWindow} t (${Math.round(percentageWindow)}%) | Total ${estimatedTokensFullHistory} t (${Math.round(percentageFull)}%) / Max ${maxContextTokens} t`
				)
			} else {
				this.progressBar.style.display = "none"; // Hide progress bar if not configured
				progressBarInner.style.width = "0%";
				if (progressBarFullHistory) progressBarFullHistory.style.width = "0%";
				this.progressBar.setAttribute("title", `AI not configured or max tokens unknown.`);
				this._updateProgressBarColor(progressBarInner, 0); // Reset color
				if (progressBarFullHistory) this._updateProgressBarColor(progressBarFullHistory, 0);
			}
		}
	}

	// Method to update the AI info display element
	_updateAIInfoDisplay() {
		if (this.aiInfoDisplay) {
			this.aiInfoDisplay.innerHTML = "";
			const currentConnId = this.activeSession?.connectionId || localStorage.getItem("cadence_default_connection_id") || AIConnections.defaultConnectionId;
			const connections = AIConnections.getConnections();
			
			connections.forEach(conn => {
				const option = document.createElement("option");
				option.value = conn.id;
				let prefix = "";
				const size = conn.size || "medium";
				if (size === "tiny") prefix = "[T] ";
				else if (size === "small") prefix = "[S] ";
				else if (size === "medium") prefix = "[M] ";
				else if (size === "large") prefix = "[L] ";
				else if (size === "ultra") prefix = "[U] ";

				let label = prefix + conn.name;
				if (conn.config?.model) {
					label += ` (${conn.config.model})`;
				}
				option.textContent = label;
				if (conn.id === currentConnId) {
					option.selected = true;
				}
				this.aiInfoDisplay.appendChild(option);
			});

			if (currentConnId) {
				this.aiInfoDisplay.value = currentConnId;
			}

			const activeAi = this.ai;
			if (activeAi && activeAi.isConfigured()) {
				const modelName = activeAi.config?.model || "No Model";
				this.aiInfoDisplay.setAttribute("title", `Connection: ${activeAi.connectionId}, Model: ${modelName}`);
			} else {
				this.aiInfoDisplay.setAttribute("title", `Connection Status: Not Configured`);
			}
		}

		if (this.thinkingBudgetSelect) {
			const sessionThinking = this.activeSession?.thinkingLevel || "auto";
			this.thinkingBudgetSelect.value = sessionThinking;
		}
	}

	// Handler for 'setting-changed' events dispatched by AI provider instances
	_handleSettingChangedExternally(event) {
		this._updateAIInfoDisplay();
		this._dispatchContextUpdate("settings_change_external");
		this.historyManager.render(); // Re-render history to show/hide welcome message
		this._setButtonsDisabledState(this._isProcessing); // Ensure buttons are updated
		this._updatePromptAreaPlaceholder(); // Update placeholder
	}

	toggleRawView() {
		this.rawViewMode = !this.rawViewMode;
		this.rawViewButton.icon = this.rawViewMode ? "unfold_less" : "unfold_more";
		this.rawViewButton.classList.toggle("active", this.rawViewMode);
		this.historyManager.render();
	}

	toggleCondensedView() {
		this.condensedViewMode = !this.condensedViewMode;
		this.condensedViewButton.icon = this.condensedViewMode ? "compress" : "expand";
		this.condensedViewButton.title = this.condensedViewMode ? "Switch to Detailed View" : "Switch to Condensed View (Current & Previous Turn Only)";
		this.condensedViewButton.classList.toggle("active", this.condensedViewMode);
		this.historyManager.render();
	}

	setGlowAnimationEnabled(enabled, showToast = false) {
		this.glowAnimationEnabled = !!enabled;
		this.config.enableGlowAnimation = this.glowAnimationEnabled;
		localStorage.setItem("aiEnableGlowAnimation", this.glowAnimationEnabled ? "true" : "false");

		if (this.glowAnimationButton) {
			this.glowAnimationButton.icon = this.glowAnimationEnabled ? "blur_on" : "blur_off";
			this.glowAnimationButton.title = this.glowAnimationEnabled ? "Disable Glowing Blob Animation" : "Enable Glowing Blob Animation";
			this.glowAnimationButton.classList.toggle("active", this.glowAnimationEnabled);
		}

		if (this.undulatingGlow) {
			this.undulatingGlow.classList.toggle('glow-disabled', !this.glowAnimationEnabled);
		}

		if (this.glowAnimationEnabled) {
			this._updateGlowForViewedSession();
		} else {
			if (this.undulatingGlow) {
				this.undulatingGlow.classList.remove('active');
			}
			if (this.conversationArea) {
				this.conversationArea.classList.remove('glow-active');
			}
		}

		if (showToast && window.modal?.toast) {
			window.modal.toast(this.glowAnimationEnabled ? "Glowing blob animation enabled" : "Glowing blob animation disabled");
		}
	}

	toggleGlowAnimation() {
		this.setGlowAnimationEnabled(!this.glowAnimationEnabled, true);
	}

	// --- Session Management Delegation ---
	get allSessionMetadata() { return this.sessionsManager.allSessionMetadata; }
	set allSessionMetadata(val) { this.sessionsManager.allSessionMetadata = val; }

	get activeSessionId() { return this.sessionsManager.activeSessionId; }
	set activeSessionId(val) { this.sessionsManager.activeSessionId = val; }

	isSessionViewed(sessionId) {
		if (this.activeSession?.activeSubAgentSessionId) {
			return this.activeSession.activeSubAgentSessionId === sessionId;
		}
		return this.activeSessionId === sessionId;
	}

	get activeSession() { return this.sessionsManager.activeSession; }
	set activeSession(val) { this.sessionsManager.activeSession = val; }

	get promptIndex() { return this.sessionsManager.promptIndex; }
	set promptIndex(val) { this.sessionsManager.promptIndex = val; }

	get _unsentPromptBuffer() { return this.sessionsManager._unsentPromptBuffer; }
	set _unsentPromptBuffer(val) { this.sessionsManager._unsentPromptBuffer = val; }

	async loadSessions(aiSessionsMetadata = [], activeSessionId = null) {
		return this.sessionsManager.loadSessions(aiSessionsMetadata, activeSessionId);
	}

	async createNewSession() {
		return this.sessionsManager.createNewSession();
	}

	async switchSession(sessionId) {
		return this.sessionsManager.switchSession(sessionId);
	}

	/**
	 * Opens the "Preview History" (compacted history) tab for the currently
	 * active session. This is the shortcut entry point behind the ALT+H
	 * keyboard binding (see _initPromptEditor) and mirrors the session context
	 * menu's "preview" action. If no session is active it shows a hint rather
	 * than failing silently.
	 */
	async _previewActiveSessionHistory() {
		const sessionId = this.activeSessionId;
		if (!sessionId) {
			window.modal?.toast("No active session to preview. Open a session first.");
			return;
		}
		await this.previewSessionHistory(sessionId);
	}

	/**
	 * Opens the "Preview History" file tab: a read-only, markdown-mode ace editor
	 * in the main editor tab bar (leftTabs) that shows exactly the compacted
	 * history this session would send to the AI â the "## title" of every
	 * non-seed cycle summary, plus the summary content of the last
	 * MAX_DIRECT_CYCLE_SUMMARIES cycles. Being a real editor tab, it keeps the
	 * AI session panel visible on screen at the same time.
	 * @param {string} sessionId - The AI session ID (from the session tab context menu).
	 */
	async previewSessionHistory(sessionId) {
		// Resolve the session's messages. Prefer the in-memory active session (authoritative
		// for this tab); otherwise fetch from the workspace DB.
		let session;
		if (sessionId === this.sessionsManager.activeSessionId && this.sessionsManager.activeSession) {
			session = this.sessionsManager.activeSession;
		} else {
			session = await workspaceClient.getSession(sessionId);
		}

		let markdown;
		if (session) {
			// Migrate to the current schema so cycle_summary fields are normalized,
			// exactly as switchSession() does before building the prompt.
			try {
				// Migrate in-memory to the current schema so cycle_summary fields are
				// normalized, exactly as switchSession() does before building the prompt.
				// We do NOT persist: the preview is a read-only operation.
				const { session: migratedSession } = SessionMigrator.migrate(session);
				session = migratedSession;
			} catch (e) {
				console.warn("[AIManager] Failed to migrate preview session:", e);
			}
			const messages = session?.messages || [];
			const built = this.historyManager._buildCompactedHistoryMarkdown(messages);
			// Dev aid: preview uses the IDENTICAL builder as prepareMessagesForAI, so
			// this string is byte-for-byte what the AI prompt receives for compacted history.
			console.debug("[AIManager] PreviewHistory (identical to AI prompt compacted_history):", built ?? "(none)");
			markdown = built ?? "# Compacted History\n\n*No compacted history yet.*\n\nCompacted history appears once agent-mode cycles have been summarized.";
		} else {
			markdown = "# Compacted History\n\n*Could not load this session's history.*";
		}

		const ui = window.ui;
		if (!ui?.openHistoryPreviewTab) {
			console.warn("[AIManager] openHistoryPreviewTab not available yet.");
			return;
		}

		// Open (or reuse) the read-only "History preview" file tab in the main
		// editor. It is an unsaved in-memory markdown tab, so the AI session panel
		// and the preview are visible at the same time.
		ui.openHistoryPreviewTab(markdown);
	}

	/**
	 * Opens a new terminal at the root of the given AI session.
	 * Uses the session's first pinned root if it has any, otherwise the
	 * workspace's default (first) root folder.
	 * @param {string} sessionId - The AI session ID to open a terminal for.
	 */
	async _openTerminalForSession(sessionId) {
		const session = sessionId === this.sessionsManager.activeSessionId
			? this.sessionsManager.activeSession
			: await workspaceClient.getSession(sessionId);

		// Resolve target directory: first pinned root, else default workspace root
		let dir = "";
		const pinnedRoot = session?.pinnedRoots?.[0];
		if (pinnedRoot && typeof pinnedRoot === "string") {
			dir = pinnedRoot;
		} else {
			const rawFolder = window.workspace?.folders?.[0];
			dir = typeof rawFolder === 'string' ? rawFolder : (rawFolder?.path || rawFolder?.name || "");
		}

		const tm = window.terminalManager;
		if (!tm) return;

		// If a standalone terminal window is open, route the terminal there instead.
		const sync = window.terminalSync;
		if (sync && sync.hasStandalone()) {
			sync.openInStandaloneWindow(dir).then(routed => {
				if (!routed) {
					// No standalone answered; fall back to the panel.
					if (window.ui?.toggleDrawer) window.ui.toggleDrawer(true);
					tm._pendingDir = dir;
					tm.createNewTerminalSession();
				}
			});
			return;
		}

		// Open the terminal drawer so the new terminal is visible
		if (window.ui?.toggleDrawer) window.ui.toggleDrawer(true);

		// Request a terminal in this directory (consumed by the next connection)
		tm._pendingDir = dir;
		tm.createNewTerminalSession();
	}

	async deleteSession(sessionId, tab) {
		return this.sessionsManager.deleteSession(sessionId, tab);
	}

	async renameCurrentSession() {
		return this.sessionsManager.renameCurrentSession();
	}

	async proceedWithImplementationPlan(comment = "", isAccepted = true) {
		return this.sessionsManager.proceedWithImplementationPlan(comment, isAccepted);
	}

	_populateInitialTabs() {
		return this.sessionsManager._populateInitialTabs();
	}

	// The old _updateSessionUI method is no longer needed and has been removed.


	/**
	 * Dispatches a custom 'context-update' event with the current chat state.
	 * This now also includes the metadata for workspace and full data for the active session.
	 * @param {string} type - The type of update (e.g., 'append_user', 'summarize', 'clear', 'settings_change').
	 * @param {object} [details={}] - Additional details relevant to the update type.
	 * @param {object} [sessionOverride=null] - Optional session to measure (token estimates + lastModified sync).
	 *   Background compaction may run against a non-active session; pass it so the progress bar reflects the
	 *   session that actually just changed. The broadcast / IndexedDB-save / token-count side-channels keep
	 *   targeting the active session (their existing contract).
	 */
	_dispatchContextUpdate(type, details = {}, sessionOverride = null) {
		// Ensure ai, historyManager are available
		if (!this.ai || !this.historyManager) {
			console.warn("Attempted to dispatch context update before AI or History Manager was ready.");
			return;
		}

		// The session whose token counts we report (the override, if given, else the active session).
		const targetSession = sessionOverride || this.activeSession;

		// Calculate tokens based on the target session's messages
		const estimatedTokensFullHistory = (this.ai.isConfigured() && targetSession) ? this.ai.estimateTokens(targetSession.messages) : 0;
		const estimatedWindow = (this.ai.isConfigured() && targetSession) ? this.ai.estimateTokens(this.historyManager.prepareMessagesForAI(targetSession)) : 0;
		const maxContextTokens = this.ai.isConfigured() ? this.ai.MAX_CONTEXT_TOKENS : 0;

		const shouldPassSessionData = this.activeSession && type !== "session_deleted" && type !== "session_closed";

		const isSync = !!this.sessionsManager?._isSyncingFromBroadcast;

		// Synchronize the target session's lastModified into allSessionMetadata before dispatching
		if (targetSession && this.allSessionMetadata) {
			const targetMeta = this.allSessionMetadata.find(s => s.id === targetSession.id);
			if (targetMeta && targetSession.lastModified) {
				targetMeta.lastModified = Math.max(targetMeta.lastModified || 0, targetSession.lastModified);
			}
		}

		const eventDetail = {
			aiProvider: this.aiProvider,
			runMode: "chat", // Always chat mode now
			estimatedTokensFullHistory: estimatedTokensFullHistory,
			estimatedWindow: estimatedWindow,
			maxContextTokens: maxContextTokens,
			type: type,
			isSync: isSync,
			// NEW: Pass the metadata for workspace and a deep copy of the full active session for IndexedDB save
			aiSessionsMetadata: {
				activeSessionId: this.activeSessionId,
				sessions: JSON.parse(JSON.stringify(this.allSessionMetadata)) // Deep copy to prevent mutation issues
			},
			activeSessionData: shouldPassSessionData ? JSON.parse(JSON.stringify(this.activeSession)) : null, // Deep copy of active session
			...details,
		};

		// Directly update the AIManager's own UI (progress bar) before dispatching
		this._updateContextUI(eventDetail);
		this._setButtonsDisabledState(this._isProcessing);

		this.panel.dispatchEvent(new CustomEvent("context-update", { detail: eventDetail }))

		// If this update was triggered by an incoming cross-tab sync, do not echo back or trigger background saves
		if (isSync) {
			return;
		}

		const nonBroadcastTypes = [
			"session_switched",
			"session_messages_loaded",
			"tokens_updated",
			"session_deleted",
			"session_closed",
			"session_renamed",
			"ai_connection_switched",
			"settings_change_external",
			"settings_change",
			"settings_save_error",
			"settings_save_success",
			"file_mode_changed",
			"summarize_error",
			"edit_prompt"
		];

		if (this.sessionsManager?._broadcast && this.activeSession && !nonBroadcastTypes.includes(type)) {
			this.sessionsManager._broadcast('session_updated', {
				sessionId: this.activeSession.id,
				lastModified: this.activeSession.lastModified,
				revision: this.activeSession.revision,
				name: this.activeSession.name,
				type: type,
				messageCount: this.activeSession.messages ? this.activeSession.messages.length : 0
			});
		}

		if (this.activeSession && !nonBroadcastTypes.includes(type)) {
			this.historyManager.updateMessageTokenCounts(this.activeSession).catch(err => {
				console.warn("[AIManager] Failed to update background token counts:", err);
			});
		}
	}

	_notifyRemoteStream(sessionId, messageId, fullResponse, updateData, phase, error) {
		if (this._remoteStreamCallback) {
			this._remoteStreamCallback(sessionId, messageId, fullResponse, updateData, phase, error);
		}
	}

	async stopAgent(sessionId = null) {
		const targetSessionId = sessionId || this.activeSessionId;
		if (!targetSessionId) return;

		// Count active sub-agents
		let activeSubAgentsCount = 0;
		for (const [id, run] of this.runningSessions) {
			if (run.type === 'agent' && run.instance?.session?.parentId === targetSessionId) {
				activeSubAgentsCount++;
			}
		}

		if (activeSubAgentsCount > 0) {
			const confirmed = await window.modal.confirm(`This session has ${activeSubAgentsCount} active sub-agents, are you sure?`, "Stop Execution");
			if (!confirmed) {
				return;
			}
		}

		// Abort agent if it's running
		const running = this.runningSessions.get(targetSessionId);
		if (running) {
			if (running.type === 'agent' && running.instance) {
				running.instance.stop("User requested stop");
			}
			if (running.controller && typeof running.controller.stop === 'function') {
				running.controller.stop();
			}
		}

		if (targetSessionId === this.activeSessionId) {
			this._abortAgent = true;
			if (this.ai && typeof this.ai.stop === 'function') {
				this.ai.stop();
			}
			this._stopGlow(targetSessionId);
			this.consecutiveHaltCount = 0;
			if (this.haltBar) {
				this.haltBar.remove();
				this.haltBar = null;
			}
			if (this.throttleBar) {
				this.throttleBar.remove();
				this.throttleBar = null;
			}
			if (this.conversationArea) {
				const containers = this.conversationArea.querySelectorAll('.prefill-progress-container');
				containers.forEach(container => container.remove());
			}
		}

		this.setSessionProcessing(targetSessionId, false);
	}

	_showHaltBar(modelMessageId, responseBlock, warnBlock) {
		if (this.haltBar) {
			this.haltBar.remove();
		}

		const haltBar = document.createElement("div");
		haltBar.className = "agent-halt-bar";
		if (this.autoContinue) {
			haltBar.classList.add("auto-continue-enabled");
		}

		haltBar.innerHTML = `
			<ui-icon style="vertical-align: middle; margin-right: 8px; font-size: 16px;">warning</ui-icon>
			<span class="halt-text">⚠️ Agent Loop Halted: No tool calls generated. There may be an issue.</span>
			<div class="halt-actions" style="display: flex; gap: 8px; align-items: center; margin-left: 12px;">
				<button class="halt-toggle theme-button secondary" style="padding: 4px 8px; font-size: 11px; min-width: 120px; background: rgba(255, 255, 255, 0.2); color: inherit; border: 1px solid rgba(255, 255, 255, 0.4); border-radius: var(--borderRadius); cursor: pointer; font-weight: 600;">
					Auto-Continue: ${this.autoContinue ? 'ON' : 'OFF'}
				</button>
				<button class="halt-continue theme-button" style="padding: 4px 8px; font-size: 11px; min-width: 80px; border-radius: var(--borderRadius); cursor: pointer; font-weight: 600;">Continue &gt;</button>
			</div>
		`;

		const toggleBtn = haltBar.querySelector(".halt-toggle");
		const continueBtn = haltBar.querySelector(".halt-continue");

		const warnContinueBtn = warnBlock ? warnBlock.querySelector(".warn-continue-btn") : null;
		const warnAutoToggle = warnBlock ? warnBlock.querySelector(".warn-auto-toggle") : null;

		const syncUIState = () => {
			toggleBtn.innerText = `Auto-Continue: ${this.autoContinue ? 'ON' : 'OFF'}`;
			if (this.autoContinue) {
				haltBar.classList.add("auto-continue-enabled");
			} else {
				haltBar.classList.remove("auto-continue-enabled");
			}
			if (warnAutoToggle) {
				warnAutoToggle.checked = this.autoContinue;
			}
		};

		const handleToggle = () => {
			this.autoContinue = !this.autoContinue;
			localStorage.setItem("aiAutoContinue", this.autoContinue);
			syncUIState();
			if (this.autoContinue) {
				handleContinue();
			}
		};

		const handleContinue = async () => {
			if (this.haltBar) {
				this.haltBar.remove();
				this.haltBar = null;
			}
			if (warnBlock && warnBlock.parentNode) {
				warnBlock.remove();
			}
			if (responseBlock && responseBlock.parentNode) {
				responseBlock.remove();
			}

			// Strip last model message
			if (this.activeSession && this.activeSession.messages) {
				this.activeSession.messages = this.activeSession.messages.filter(m => m.id !== modelMessageId);
				this.activeSession.lastModified = Date.now();
				await workspaceClient.setSession(this.activeSession.id, this.activeSession);
			}

			this.consecutiveHaltCount = 0; // Reset manual continue count
			this._isProcessing = true;
			this._setButtonsDisabledState(true);
			this.activeAgent = new Agent(this, this.activeSession, this.ai);
			await this.activeAgent.run(null, null);
			this.activeAgent = null;
		};

		toggleBtn.onclick = handleToggle;
		continueBtn.onclick = handleContinue;

		if (warnContinueBtn) {
			warnContinueBtn.onclick = handleContinue;
		}
		if (warnAutoToggle) {
			warnAutoToggle.onchange = (e) => {
				this.autoContinue = e.target.checked;
				localStorage.setItem("aiAutoContinue", this.autoContinue);
				syncUIState();
				if (this.autoContinue) {
					handleContinue();
				}
			};
		}

		this.chatContainer.append(haltBar);
		this.haltBar = haltBar;
	}

	async generate() {
		if (this._isProcessing) {
			const promptText = this.promptEditor.getValue().trim();
			if (!promptText && this.pendingImages.length === 0) return;

			if (!this.activeSession.promptQueue) {
				this.activeSession.promptQueue = [];
			}
			this.activeSession.promptQueue.push({
				id: crypto.randomUUID(),
				content: promptText,
				images: this.pendingImages.length > 0 ? this.pendingImages.map(img => ({ id: img.id, name: img.name, data: img.data, mimeType: img.mimeType })) : undefined,
				timestamp: Date.now()
			});
			this.activeSession.lastModified = Date.now();
			await workspaceClient.setSession(this.activeSession.id, this.activeSession);
			this.promptEditor.setValue("");
			this._resizePromptArea();
			
			// Re-render history to show the queued prompts at the bottom
			this.historyManager.render();
			return;
		}

		this.consecutiveHaltCount = 0; // Reset on new user prompt submission
		this._abortAgent = false;
		if (!this.ai || !this.ai.isConfigured()) {
			console.warn("AI is not configured. Cannot generate response.");
			window.modal.notice("AI provider is not configured. Please open the Settings panel (gear icon) to set up your API keys and select a model.", "AI Not Configured");
			this._isProcessing = false;
			this._setButtonsDisabledState(false);
			return;
		}

		if (!this.activeSession) {
			console.log("No active session found. Automatically creating a new session...");
			const promptValue = this.promptEditor.getValue();
			await this.createNewSession();
			// Wait a brief moment for the tab switch and activeSession setup to complete
			await new Promise(resolve => setTimeout(resolve, 200));
			if (!this.activeSession) {
				window.modal.notice("No active chat session. Please click the '+' icon or select a tab to start chatting.", "No Active Session");
				this._isProcessing = false;
				this._setButtonsDisabledState(false);
				return;
			}
			this.promptEditor.setValue(promptValue, -1);
		}

		const targetSession = this.activeSession;
		const targetSessionId = this.activeSessionId;
		const targetAI = this.ai;
		const targetAgentMode = targetSession ? (targetSession.agentMode ?? this.agentMode) : this.agentMode;
		const targetForgivenessMode = targetSession ? (targetSession.forgivenessMode ?? this.forgivenessMode) : this.forgivenessMode;

		// Clear min-height from all previous response blocks to let them reflow naturally.
		this.conversationArea.querySelectorAll('.response-block').forEach(block => {
			block.style.minHeight = '';
		});

		this._unsentPromptBuffer = null; // Clear the unsent prompt buffer on submission.
		this.setSessionProcessing(targetSessionId, true, targetAgentMode ? 'agent' : 'chat', targetAgentMode ? null : targetAI);

		const userPrompt = this.promptEditor.getValue().trim();

		if (!userPrompt && this.pendingImages.length === 0) {
			this.setSessionProcessing(targetSessionId, false);
			return;
		}

		// Force re-enable autoscroll upon user prompt submission
		this._autoscrollEnabled = true;
		this._hideAutoscrollChip();
		if (this.activeSession) {
			this.activeSession.autoscrollEnabled = true;
		}
		this.scrollToBottom(true);

		// Check for automatic compaction before processing the new prompt.
		if (targetAgentMode) {
			// Agent mode: token-based cycle compaction trigger (replaces the old total-tokens summarizeThreshold
			// gate). When the UNCOMPACTED region (everything after the last cycle_summary, up to the tail —
			// the new prompt hasn't been appended yet, hence headId = null) reaches 2× the connection's
			// maxPrefill, it's condensed into a cycle_summary: background on a separate connection when one
			// is available (tail seed as continuity anchor, replaced in-place on completion), else deferred to
			// the agent-loop preemption (toast + progress chip) on the next turn start. Below threshold this
			// is a cheap no-op (one backward scan + a tail token tally) that runs on every prompt.
			this.historyManager.checkCycleCompactionTrigger(targetSession, { source: "prompt" });
		} else {
			// Standard mode: the traditional total-tokens summarizeThreshold gate (unchanged).
			const estimatedTokensBeforeNewPrompt = targetAI.estimateTokens(targetSession.messages);
			const maxContextTokens = targetAI.MAX_CONTEXT_TOKENS;
			if (
				maxContextTokens > 0 &&
				(estimatedTokensBeforeNewPrompt / maxContextTokens) * 100 >= this.config.summarizeThreshold
			) {
				console.log(
					`Context at ${Math.round(
						(estimatedTokensBeforeNewPrompt / maxContextTokens) * 100
					)}%, triggering summarization.`
				);
				await this.historyManager.performSummarization(); // Await summarization before continuing (standard mode only).
			}
		}

		// NEW: Check for stale context files and handle user interaction
		const proceed = await this._checkForStaleContextFiles(userPrompt);
		if (!proceed) {
			// Abort was chosen. _checkForStaleContextFiles handles restoration.
			this.setSessionProcessing(targetSessionId, false);
			return;
		}
		// Now that checks are passed, add prompt to history and clear the editor
		const activePromptHistory = targetSession.promptHistory;
		const lastPrompt = activePromptHistory.length > 0 ? activePromptHistory[activePromptHistory.length - 1].trim() : null;
		if (lastPrompt && lastPrompt === userPrompt) {
			console.log("Skipping adding duplicate contiguous prompt to history.");
			this.promptIndex = activePromptHistory.length; // Keep index at end
		} else {
			activePromptHistory.push(userPrompt);
			while (activePromptHistory.length > MAX_PROMPT_HISTORY) {
				activePromptHistory.shift();
				if (this.promptIndex > 0) this.promptIndex--;
			}
			this.promptIndex = activePromptHistory.length; // Set index to end after adding
		}
		this.promptEditor.setValue("");
		this._resizePromptArea();
		// Process prompt for @ tags, always using "chat" logic now.
		const { processedPrompt, contextItems } = await targetAI._getContextualPrompt(
            userPrompt, 
            "chat", 
            targetSession.evergreenFiles,
            targetAgentMode
        );

		// NEW: Remove any existing context items for the same files being added in this turn
		if (contextItems.length > 0) {
			const newFileIds = new Set(contextItems.map(item => item.id));
			targetSession.messages = targetSession.messages.filter(msg =>
				!(msg.type === "file_context" && newFileIds.has(msg.id))
			);
		}

		// Update active session's messages
		contextItems.forEach((item) => {
			const contextMessage = {
				type: "file_context",
				id: item.id, // This is the unique path
				filename: item.filename,
				language: item.language,
				content: item.content,
				timestamp: Date.now(),
				mode: targetAgentMode ? 'outline' : 'full',
				tokenCount: targetAI?.estimateTokens ? targetAI.estimateTokens(item.content) : Math.ceil((item.content || '').length / 3.2)
			};
			
			if (targetAgentMode) {
				window.conduit.wsGetOutline(item.id).then(res => {
					contextMessage.outline = res.data;
					if (this.activeSessionId === targetSessionId) {
						this.historyManager.render();
					}
				}).catch(err => console.error("Failed to get outline", err));
			}

			targetSession.messages.push(contextMessage);
			// NEW: Add context files to the file bar instead of the main chat area
			if (this.activeSessionId === targetSessionId) {
				this.fileBar.add(contextMessage);
			}
		});

		let userMessage = null;
		let userMessageElement = null; // To hold the DOM element of the user's prompt
		if (processedPrompt || this.pendingImages.length > 0) {
			userMessage = {
				role: "user",
				type: "user",
				content: processedPrompt,
				timestamp: Date.now(),
				id: crypto.randomUUID(),
				tokenCount: targetAI?.estimateTokens ? targetAI.estimateTokens(processedPrompt || "") : Math.ceil((processedPrompt || "").length / 3.2)
			};
			if (this.pendingImages.length > 0) {
				userMessage.images = this.pendingImages.map(img => ({ id: img.id, name: img.name, data: img.data, mimeType: img.mimeType }));
			}
			targetSession.messages.push(userMessage);
			if (this.activeSessionId === targetSessionId) {
				userMessageElement = this.historyManager.appendMessageElement(userMessage);
			}
			// Clear pending images now that they've been sent
			this.pendingImages = [];
			this.imageBar.clear();
		} else {
			// Scenario: Context items were added, but no user prompt was given.
			// In this case, we don't call the AI, acknowledge the context addition, and abort.
			if (contextItems.length > 0) {
				const fileNames = contextItems.map(item => `**${item.filename}**`).join(', ');
				if (this.activeSessionId === targetSessionId) {
					this.historyManager.addMessage({
						type: "system_message",
						content: `Files added to context: ${fileNames}.`,
						timestamp: Date.now(),
					}, false);
				}
				// We still need to save the session since context items were added.
				targetSession.lastModified = Date.now();
				await workspaceClient.setSession(targetSession.id, targetSession);
				if (this.activeSessionId === targetSessionId) {
					this._dispatchContextUpdate("context_files_updated");
				}
			}
			this.setSessionProcessing(targetSessionId, false);
			return; // Exit the function as there's no prompt to send to the AI.
		}

		// Save session and dispatch update now that we've confirmed there's a user prompt.
		// Update lastModified timestamp for the session
		targetSession.lastModified = Date.now();
		// Save the active session to IndexedDB immediately after adding user prompt and context
		const setRes = await workspaceClient.setSession(targetSession.id, targetSession);
		if (setRes && setRes.ok) {
			targetSession.revision = parseInt(setRes.headers.get('X-Session-Revision')) || targetSession.revision;
		}

		// Render updated history in UI and dispatch event
		if (this.activeSessionId === targetSessionId) {
			this._dispatchContextUpdate("append_user"); // This will also save workspace metadata
		}

		// Asynchronously tokenize the user prompt
		if (userMessage) {
			this.historyManager.tokenizeMessage(userMessage, targetSession).catch(err => {
				console.warn("[AIManager] Async userMessage tokenization error:", err);
			});
		}

		// Auto-rename if this is the first message and the name is default
		if (targetSession.messages.filter(m => m.type === 'user').length === 1 && targetSession.name.startsWith("Chat ")) {
			// Don't await it, let it run in the background
			this.sessionsManager.autoRenameSession(userMessage.content, targetSession);
		}

		if (targetAgentMode) {
			const agent = new Agent(this, targetSession, targetAI);
			const runningSession = this.runningSessions.get(targetSessionId);
			if (runningSession) {
				runningSession.instance = agent;
			}
			try {
				await agent.run(userMessage, userMessageElement);
				this.setSessionProcessing(targetSessionId, false);
			} catch (e) {
				console.error(e);
				this._updateTabStatus(targetSessionId, "halted");
				this.runningSessions.delete(targetSessionId);
				this._setButtonsDisabledState(this._isProcessing);
			} finally {
				this.processNextQueuedPrompt(targetSessionId);
			}
			return;
		}
		// NEW: Create and append the new ui-loader-bar *before* the response block
		// Ensure we calculate the space needed for the loader + response block, accounting for the file bar.
		const fileBarContainer = this.panel.querySelector('.ai-filebar-container');
		const fileBarHeight = fileBarContainer ? fileBarContainer.offsetHeight : 0;
		const availableHeightForResponse = this.conversationArea.clientHeight - (fileBarHeight + 16);

		// Prepare placeholder for AI response
		const modelMessageId = crypto.randomUUID(); // Pre-generate ID for the upcoming model response
		const responseBlock = this.historyManager.createStreamingBlock(modelMessageId, "model", targetSessionId);
		
		if (this.isSessionViewed(targetSessionId)) {
			this._startGlow(targetSessionId);
			this.conversationArea.append(responseBlock);

			// NEW: Scroll the conversation area so the user's prompt is near the top.
			if (userMessageElement) {
				// We account for the sticky file bar's height, just like you remembered!
				const fileBarContainer = this.panel.querySelector('.ai-filebar-container');
				const fileBarOffset = fileBarContainer ? fileBarContainer.offsetHeight : 0;
				const PADDING_FROM_TOP = 8; // A little extra breathing room
				this.conversationArea.scrollTop = userMessageElement.offsetTop - fileBarOffset - PADDING_FROM_TOP;
			}
		}

		const callbacks = {
			onUpdate: (fullResponse, updateData = null) => { // Update the responseBlock directly
				const toolCalls = updateData?.toolCalls ?? callbacks.toolCalls;
				const thought = updateData?.thought ?? callbacks.thought;
				const isThinking = updateData?.isThinking ?? callbacks.isThinking;
				if (toolCalls && toolCalls.length > 0) {
					this._startGlow(targetSessionId);
				} else {
					this._stopGlow(targetSessionId);
				}
				const shouldScroll = this._shouldAutoScroll();
				responseBlock.updateContent(fullResponse, false, toolCalls, thought, isThinking);
				if (this.isSessionViewed(targetSessionId) && shouldScroll && this.conversationArea) {
					this.scrollToBottom(true);
				}
				this._notifyRemoteStream(targetSessionId, modelMessageId, fullResponse, updateData, "update");
			},
			onDone: async (fullResponse, contextRatioPercent) => { // Mark async to await set
				this._stopGlow(targetSessionId);
				// First, update the session data and add the delete button to the user's prompt.
				const modelMessage = { id: modelMessageId, role: "model", type: "model", content: fullResponse, diffStatuses: [], timestamp: Date.now() };
				if (callbacks.thought) {
					modelMessage.thought = callbacks.thought;
				}
				if (callbacks.totalThinkingMs !== undefined) {
					modelMessage.thoughtDurationMs = callbacks.totalThinkingMs;
				}
				if (callbacks.thoughtSignature) {
					modelMessage.thoughtSignature = callbacks.thoughtSignature;
				}
				if (callbacks.toolCalls && callbacks.toolCalls.length > 0) {
					modelMessage.toolCalls = callbacks.toolCalls.map(tc => {
						const sig = tc.thoughtSignature || tc.thought_signature || callbacks.thoughtSignature;
						return {
							...tc,
							...(sig ? { thoughtSignature: sig } : {})
						};
					});
				}
				targetSession.messages.push(modelMessage);
				if (this.isSessionViewed(targetSessionId)) {
					this.historyManager.addInteractionToLastUserMessage(userMessage); // Add delete button to user prompt
				}
				targetSession.lastModified = Date.now();
				await workspaceClient.setSession(targetSession.id, targetSession);

				// Now, render the final response in the UI using finalize().
				responseBlock.finalize(fullResponse, modelMessage);

				// NEW: Chat-mode output checks for diff blocks
				if (!targetAgentMode) {
					const diffBlocks = responseBlock.querySelectorAll("pre[data-original-diff-content]");
					if (diffBlocks.length > 0) {
						let anyFailed = false;
						let failedFilename = "";
						let failedPath = "";
						
						for (let index = 0; index < diffBlocks.length; index++) {
							const pre = diffBlocks[index];
							const rawDiff = pre.dataset.originalDiffContent;
							if (!rawDiff) continue;

							const targetPathMatch = rawDiff.match(/^\+\+\+ b\/(.+)$/m) || rawDiff.match(/^\+\+\+ (.+)$/m);
							if (!targetPathMatch || !targetPathMatch[1]) continue;

							const targetPath = targetPathMatch[1];
							let tab = await targetAI._getTabSessionByPath(targetPath);
							if (!tab) {
								const fileData = targetAI._findFileByPath(targetPath);
								if (fileData && window.ui && window.ui.fileList && window.ui.fileList.open) {
									await window.ui.fileList.open(fileData);
									tab = await targetAI._getTabSessionByPath(fileData.path);
								}
							}

							let currentContent = "";
							if (tab && tab.config && tab.config.session) {
								currentContent = tab.config.session.getValue();
							} else {
								// Fallback: try looking in file_context from history
								let contextContent = null;
								const normalizedTargetPath = targetPath.startsWith('/') ? targetPath.substring(1) : targetPath;
								for (let i = targetSession.messages.length - 1; i >= 0; i--) {
									const msg = targetSession.messages[i];
									if (msg.type === "file_context" && msg.id) {
										const normalizedMsgId = msg.id.startsWith('/') ? msg.id.substring(1) : msg.id;
										if (normalizedMsgId === normalizedTargetPath || normalizedMsgId.endsWith(normalizedTargetPath)) {
											contextContent = msg.content;
											break;
										}
									}
								}
								if (contextContent !== null) {
									currentContent = contextContent;
								}
							}

							const testMergedContent = DiffHandler.applyAIResponseDiff(currentContent, rawDiff);
							if (testMergedContent === null) {
								anyFailed = true;
								failedPath = targetPath;
								failedFilename = targetPath.split('/').pop();
								break;
							} else if (targetForgivenessMode) {
								// Chat+forgiveness mode: Successful merge commits directly to the current file buffer (Ace session)
								if (tab && tab.config && tab.config.session) {
									const filePathForBackup = tab.config.path;
									let backupId = "";
									const activeSession = targetSession;
									const existingBackups = (activeSession?.modifiedFiles && activeSession.modifiedFiles[filePathForBackup]) || [];
									const milestoneTs = activeSession?.lastMilestoneTimestamp || 0;
									const currentMilestoneBackup = existingBackups.length > 0 && existingBackups[existingBackups.length - 1].timestamp >= milestoneTs
										? existingBackups[existingBackups.length - 1]
										: null;

									if (currentMilestoneBackup) {
										backupId = currentMilestoneBackup.backupId;
									} else {
										try {
											const actId = modelMessage.id || activeSession?.id || "default";
											backupId = await AgentBackup.create(filePathForBackup, currentContent, actId);
											
											if (activeSession) {
												activeSession.modifiedFiles = activeSession.modifiedFiles || {};
												if (!activeSession.modifiedFiles[filePathForBackup]) {
													activeSession.modifiedFiles[filePathForBackup] = [];
												}
												activeSession.modifiedFiles[filePathForBackup].push({
													backupId: backupId,
													timestamp: Date.now(),
													sourceId: actId
												});
											}
										} catch (e) {
											console.error("[ChatDiff] Failed to create backup:", e);
										}
									}

									// Commit merged content to current editor buffer (without saving)
									const session = tab.config.session;
									const doc = session.getDocument();
									const lastRow = doc.getLength() - 1;
									const lastCol = doc.getLine(lastRow).length;
									const Range = (window.ace.require ? window.ace.require("ace/range").Range : null) || window.ace.Range;
									const fullRange = new Range(0, 0, lastRow, lastCol);
									session.replace(fullRange, testMergedContent);
									
									// Enable diff review tracking vs current buffer
									tab.config.viewMode = "diff";
									tab.config.backupId = backupId;
									
									// Mark as applied in modelMessage and update apply button UI
									modelMessage.diffStatuses[index] = true;
									
									const applyBtn = pre.querySelector("ui-button:not(.expand-collapse-button)");
									if (applyBtn) {
										applyBtn.classList.remove("diff-apply-failed");
										applyBtn.classList.add("diff-apply-success");
										applyBtn.icon = "done";
										applyBtn.title = "Diff applied successfully!";
									}

									// Focus and Redraw (activates split diff view automatically)
									if (this.activeSessionId === targetSessionId) {
										tab.click();
									}

									if (this.activeSessionId === targetSessionId) {
										this.historyManager.addMessage({
											type: "system_message",
											content: `Diff successfully applied to **${targetPath}** in Forgiveness Mode. Remember to save the file.`,
											timestamp: Date.now(),
										});
									}
								}
							}
						}

						if (anyFailed && this.isSessionViewed(targetSessionId)) {
							// Notify user of failed merge and ask for choice
							const choice = await window.modal.confirm(
								`The generated diff for <strong>${failedFilename}</strong> could not be applied automatically. Would you like to review it manually or retry?`,
								"Diff Application Failed",
								["Manual Review", "Retry"]
							);
							if (choice === false) { // "Retry" is second button (resolves to false)
								this.promptEditor.setValue(`your diff for ${failedPath} could not be applied, please try again`);
								this.generate();
							}
						} else if (targetForgivenessMode) {
							// Update IndexedDB to persist the updated diffStatuses and backup references
							const setRes = await workspaceClient.setSession(targetSession.id, targetSession);
					if (setRes && setRes.ok) {
						targetSession.revision = parseInt(setRes.headers.get('X-Session-Revision')) || targetSession.revision;
					}
						}
					}
				}

			if (this.isSessionViewed(targetSessionId)) {
				this._dispatchContextUpdate("append_model"); // Dispatch after model response
			}

			this._notifyRemoteStream(targetSessionId, modelMessageId, fullResponse, null, "done");
			this.setSessionProcessing(targetSessionId, false);
			this.processNextQueuedPrompt(targetSessionId);
		},
		onError: async (error) => { // Mark async to await set
			this._stopGlow(targetSessionId);
				// The spinner is also removed here when innerHTML is overwritten.
				responseBlock.style.minHeight = ''; // Reset min-height on error too
				if (typeof responseBlock.updateContent === 'function') {
					responseBlock.updateContent(`Error: ${error.message}`);
				} else {
					responseBlock.innerHTML = `Error: ${error.message}`;
				}
				console.error(`Error calling ${targetAI.config?.model || "AI"} API:`, error);

				const errorMessage = {
					id: modelMessageId, // Use the pre-generated ID for the block
					role: "error",
					type: "error",
					content: `Error: ${error.message}`,
					timestamp: Date.now(),
					diffStatuses: [], // Initialize even for errors, though no diffs expected here
				};
				targetSession.messages.push(errorMessage);
				// Update lastModified timestamp and save the active session
				// No interaction added for errors.
				targetSession.lastModified = Date.now();
				await workspaceClient.setSession(targetSession.id, targetSession);

			if (this.isSessionViewed(targetSessionId)) {
				this._dispatchContextUpdate("append_error");
			}

			this._notifyRemoteStream(targetSessionId, modelMessageId, error.message, null, "error", error.message);
			this.setSessionProcessing(targetSessionId, false);
			this.processNextQueuedPrompt(targetSessionId);
		},
		onContextRatioUpdate: (ratio) => { /* ... */ },
			onPrefillProgress: (progressData) => {
				if (this.activeSessionId === targetSessionId) {
					const total = progressData.total;
					const cache = progressData.cache || 0;
					const processed = progressData.processed;
					const pct = (total - cache > 0) ? Math.round(((processed - cache) / (total - cache)) * 100) : (total > 0 ? Math.round((processed / total) * 100) : 0);
					this._showPrefillProgress(responseBlock, pct, progressData);
				}
			},
		};

		// Since we now return early if `processedPrompt` is empty, we can unconditionally call the AI here.
		const messagesForAI = this.historyManager.prepareMessagesForAI();
		const systemPrompt = await this.getSystemPrompt();
		targetAI.chat(messagesForAI, callbacks, systemPrompt, targetSession); // Pass session so per-session thinkingLevel override applies.
	}

	_parseToolCalls(content) {
		const parsed = this.messageRenderer.parseBlocks(content);
		const tc = parsed.toolCallBlocks.find(b => b.closed);
		if (!tc) return null;

		const toolName = tc.name;
		const toolArgsContent = content.substring(tc.contentStartIdx, tc.contentEndIdx);
		const args = {};

		// Extract any nested XML tags as args
		const tagRegex = /<([a-zA-Z0-9_-]+)>([\s\S]*?)<\/\1>/g;
		let tagMatch;
		while ((tagMatch = tagRegex.exec(toolArgsContent)) !== null) {
			const key = tagMatch[1];
			let val = tagMatch[2];
			if (key !== 'search' && key !== 'replace' && key !== 'content') {
				val = val.trim();
			}
			args[key] = val;
		}

		return {
			name: toolName,
			arguments: args,
			raw: content.substring(tc.startIdx, tc.endIdx)
		};
	}

	_parseAllToolCalls(content) {
		if (!content) return [];
		const parsed = this.messageRenderer.parseBlocks(content);
		const closedTcs = parsed.toolCallBlocks.filter(b => b.closed);
		if (closedTcs.length === 0) return [];

		return closedTcs.map(tc => {
			const toolName = tc.name;
			const toolArgsContent = content.substring(tc.contentStartIdx, tc.contentEndIdx);
			const args = this.messageRenderer.parseToolArgs(toolArgsContent);

			return {
				name: toolName,
				arguments: args,
				raw: content.substring(tc.startIdx, tc.endIdx)
			};
		});
	}

	_validateToolArguments(toolCall, session = null) {
		if (!toolCall) return null;
		const isPlanning = session ? (session.planningMode ?? this.planningMode) : this.planningMode;
		if (isPlanning && (toolCall.name === "create_file" || toolCall.name === "edit_file")) {
			return `Tool Error: Tool "${toolCall.name}" is not allowed while in planning mode.`;
		}
		if (toolCall.name === "edit_file") {
			const args = toolCall.arguments || {};
			if (!args.path) {
				return `Tool Error: edit_file requires "path" parameter.`;
			}
			const hasSingleEdit = args.search !== undefined && args.replace !== undefined;
			const hasEditsArray = Array.isArray(args.edits) && args.edits.length > 0;
			if (!hasSingleEdit && !hasEditsArray) {
				return `Tool Error: edit_file requires either (search, replace) parameters or an "edits" array of [{ search, replace }].`;
			}
			return null;
		}
		const toolDef = tools.find(t => t.name === toolCall.name);
		if (toolDef && toolDef.parameters && Array.isArray(toolDef.parameters.required)) {
			const args = toolCall.arguments || {};
			for (const reqParam of toolDef.parameters.required) {
				if (args[reqParam] === undefined || args[reqParam] === null || (args[reqParam] === "" && reqParam !== "replace" && reqParam !== "content")) {
					return `Tool Error: ${toolCall.name} requires "${reqParam}" parameter`;
				}
			}
		}
		return null;
	}

	_showAgentApprovalCard(toolCall) {
		return new Promise((resolve) => {
			const card = document.createElement("div");
			card.className = "agent-approval-card";

			let detailHtml = "";
			if (toolCall.name === "edit_file") {
				const args = toolCall.arguments || {};
				let diffSections = "";
				if (Array.isArray(args.edits) && args.edits.length > 0) {
					diffSections = args.edits.map((ed, i) => `
						<div class="diff-edit-item" style="margin-bottom: 8px;">
							${args.edits.length > 1 ? `<div style="font-size: 11px; font-weight: bold; margin-bottom: 4px; opacity: 0.8;">Edit ${i + 1} of ${args.edits.length}:</div>` : ''}
							<div class="diff-section remove">
								<span class="diff-label">Remove:</span>
								<pre><code>${this._escapeHtml(ed.search || ed.searchString || "")}</code></pre>
							</div>
							<div class="diff-section add">
								<span class="diff-label">Add:</span>
								<pre><code>${this._escapeHtml(ed.replace !== undefined ? ed.replace : (ed.replacementString ?? ""))}</code></pre>
							</div>
						</div>
					`).join("");
				} else {
					diffSections = `
						<div class="diff-section remove">
							<span class="diff-label">Remove:</span>
							<pre><code>${this._escapeHtml(args.search || args.searchString || "")}</code></pre>
						</div>
						<div class="diff-section add">
							<span class="diff-label">Add:</span>
							<pre><code>${this._escapeHtml(args.replace !== undefined ? args.replace : (args.replacementString ?? ""))}</code></pre>
						</div>
					`;
				}
				detailHtml = `
					<div class="approval-header">
						<ui-icon>edit</ui-icon>
						<span>Approve File Edit</span>
					</div>
					<div class="approval-path">File: <code>${args.path}</code></div>
					<div class="approval-diff-preview">
						${diffSections}
					</div>
				`;
			} else if (toolCall.name === "create_file") {
				detailHtml = `
					<div class="approval-header">
						<ui-icon>note_add</ui-icon>
						<span>Approve New File Creation</span>
					</div>
					<div class="approval-path">File: <code>${toolCall.arguments.path}</code></div>
					<div class="approval-diff-preview">
						<div class="diff-section add">
							<span class="diff-label">Content:</span>
							<pre><code>${this._escapeHtml(toolCall.arguments.content.slice(0, 500))}${toolCall.arguments.content.length > 500 ? '\n... (truncated)' : ''}</code></pre>
						</div>
					</div>
				`;
			}

			card.innerHTML = `
				<div class="card-summary-header" style="display: none;">
					<ui-icon>${toolCall.name === 'edit_file' ? 'edit' : 'note_add'}</ui-icon>
					<span class="summary-status"></span>
					<span class="summary-path">${toolCall.arguments.path}</span>
					<ui-icon class="expand-indicator">expand_more</ui-icon>
				</div>
				<div class="card-details-content">
					${detailHtml}
					<div class="approval-actions">
						<button class="approve-btn theme-button primary"><ui-icon>check</ui-icon> Approve</button>
						<button class="reject-btn theme-button secondary"><ui-icon>close</ui-icon> Reject</button>
					</div>
				</div>
			`;

			const approveBtn = card.querySelector('.approve-btn');
			const rejectBtn = card.querySelector('.reject-btn');
			const summaryHeader = card.querySelector('.card-summary-header');
			const summaryStatus = card.querySelector('.summary-status');
			const actionsDiv = card.querySelector('.approval-actions');

			const finalizeCard = (statusText, className) => {
				card.classList.add(className);
				card.classList.add('action-decided');

				// Hide approval buttons completely
				if (actionsDiv) actionsDiv.remove();

				// Set collapsed summary info
				if (summaryStatus) summaryStatus.textContent = statusText;
				if (summaryHeader) summaryHeader.style.display = 'flex';

				// Add click listener to toggle expanding
				summaryHeader.addEventListener('click', (e) => {
					e.stopPropagation();
					card.classList.toggle('expanded');
				});
			};

			approveBtn.addEventListener('click', () => {
				finalizeCard(toolCall.name === 'edit_file' ? 'Edited' : 'Created', 'approved');
				resolve(true);
			});

			rejectBtn.addEventListener('click', () => {
				finalizeCard(toolCall.name === 'edit_file' ? 'Rejected Edit' : 'Rejected Creation', 'rejected');
				resolve(false);
			});

			const shouldScroll = this._shouldAutoScroll();
			this.conversationArea.append(card);
			if (shouldScroll && this.conversationArea) {
				this.scrollToBottom(true);
			}
		});
	}

	async generateCycleSummary(cycleMessages, opts = null) {
		if (!this.ai || !this.ai.isConfigured()) return "";

		// Optional caller context for richer summarization:
		//   opts.session            — the session object, so we can read preceding cycle summaries (Phase 2.1).
		//   opts.targetCycleEndMsgId— the stable id of the target cycle's last message, so we only take PRIOR summaries.
		const priorSession = opts?.session || null;
		const targetCycleEndMsgId = opts?.targetCycleEndMsgId || null;

		const eligibleMessages = cycleMessages.filter(
			(msg) => msg.type === "user" || msg.type === "model" || msg.type === "tool_response"
		);

		// Helper to safely slice strings without splitting UTF-16 surrogate pairs (e.g. emojis)
		const safeSlice = (str, start, end) => {
			if (!str) return "";
			let s = start !== undefined ? (start < 0 ? Math.max(0, str.length + start) : Math.min(str.length, start)) : 0;
			let e = end !== undefined ? (end < 0 ? Math.max(0, str.length + end) : Math.min(str.length, end)) : str.length;
			if (s > 0 && s < str.length && str.charCodeAt(s) >= 0xDC00 && str.charCodeAt(s) <= 0xDFFF) {
				s++;
			}
			if (e > 0 && e <= str.length && str.charCodeAt(e - 1) >= 0xD800 && str.charCodeAt(e - 1) <= 0xDBFF) {
				e--;
			}
			return str.slice(s, e);
		};

		const sanitizeSurrogates = (str) => {
			if (typeof str !== 'string') return str;
			if (typeof str.toWellFormed === 'function') {
				return str.toWellFormed();
			}
			return str.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
		};

		// Distill messages to capture essential intent and action without bloating context
		const distillMessage = (msg) => {
			let content = msg.content || "";
			
			// 1. Strip raw thinking blocks from summarization prompt
			content = content.replace(/<thought>[\s\S]*?<\/thought>/gi, '');
			content = content.replace(/<think>[\s\S]*?<\/think>/gi, '');
			content = content.replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, '');

			if (msg.type === "tool_response") {
				// Truncate massive tool response outputs (e.g. huge file reads or directory listings)
				if (content.length > 500) {
					content = safeSlice(content, 0, 200) + "\n...[truncated for summarization]...\n" + safeSlice(content, -200);
				}
				return sanitizeSurrogates(`[Tool Response]\n${content.trim()}`);
			}

			if (msg.role === "model") {
				// Reasoning (reasoning-model messages carry it in `msg.thought`, tag-free; inline thought
				// blocks in `content` were already stripped above). Include it so the summarizer sees WHY
				// the agent acted, not just WHAT it did. Labeled and placed first (it drives the actions).
				let thought = msg.thought || ""
				if (thought.length>500) {
					thought = safeSlice(thought, 0, 200) + "\n...[truncated for summarization]...\n" + safeSlice(thought, -200);
				}
				const thoughtBlock = thought ? `[Cadence Reasoning]\n${thought.trim()}\n` : "";

				// If model did a tool call, summarize the tool call parameters concisely
				if (msg.toolCalls && msg.toolCalls.length > 0) {
					const toolDetails = msg.toolCalls.map(tc => {
						const call = tc.functionCall || tc;
						const name = call.name;
						const args = typeof call.args === 'string' ? JSON.parse(call.args || '{}') : (call.args || {});
						let argSummary = "";
						if (args.path) argSummary = `path: ${args.path}`;
						else if (args.command) argSummary = `cmd: ${args.command}`;
						else if (args.query) argSummary = `query: ${args.query}`;
						return `[Action: ${name} (${argSummary})]`;
					}).join(" ");
					
					// Combine reasoning + tool details + any accompanying text
					const cleanText = content.replace(/[\s\S]*?<\/tool_call>/gi, '').trim();
					return sanitizeSurrogates(`[Cadence]\n${thoughtBlock}${toolDetails}${cleanText ? `\n${cleanText}` : ''}`);
				}
				return sanitizeSurrogates(`[Cadence]\n${thoughtBlock}${content.trim()}`);
			}

			return sanitizeSurrogates(`[User]\n${content.trim()}`);
		};

		if (eligibleMessages.length === 0) return "";

		const distilledTurns = eligibleMessages.map(distillMessage).filter(Boolean);
		if (distilledTurns.length === 0) return "";

		// Select a connection for the summarization call. A caller-provided `connectionId` override wins
		// unconditionally (the agent-loop preemption uses this to force the compaction onto the session's
		// own primary connection when no separate connection is available). Otherwise, prefer a *separate*
		// (non-primary) connection so the compaction can run in the background without contending with the
		// active prompt. Among the available non-busy connections, prefer the fastest one (highest average
		// tokens/sec) so the summary arrives sooner; fall back to the size-based heuristic when telemetry is empty.
		const primaryConnId = this.ai?.connectionId;
		const overrideConnId = opts?.connectionId || null;
		const summarizationConnId = overrideConnId || await this._selectCompactionConnection(primaryConnId);

		const summarizationAI = AIConnections.getInstance(summarizationConnId) || this.ai;
		const maxTokens = summarizationAI.MAX_CONTEXT_TOKENS || 8192;

		// Cap the per-part summarization budget: hard 48k ceiling, the summarization connection's own
		// maxPrefill when set (prefillCap is null when maxPrefill is "none"/unset → no prefill-based
		// cap), and the existing 60%-of-context-window floor (2k floor). A single summarization call
		// should never exceed any of these bounds.
		const summarizationConn = AIConnections.getConnection(summarizationConnId);
		const prefillCap = resolvePrefillTokens(summarizationConn?.maxPrefill);
		const budgetTokens = Math.min(
			49152,                                             // Hard 48k ceiling
			prefillCap ?? Number.MAX_SAFE_INTEGER,             // Connection's maxPrefill, when set
			Math.max(2000, Math.floor(maxTokens * 0.6))       // Existing 60%-of-context window (2k floor)
		);

		// Phase 2.1 — Build a PRIOR CYCLE CONTEXT section from the session's PRECEDING (non-seed)
		// cycle summaries so the summarizer has continuity into the cycle being summarized now.
		// Token-capped: the newest MAX_DIRECT_CYCLE_SUMMARIES keep full content; older ones become
		// title-only. Omitted entirely when there are no prior summaries (no wasted tokens).
		const buildPriorCycleContext = () => {
			if (!priorSession || !Array.isArray(priorSession.messages)) return "";
			const all = priorSession.messages;

			// Determine which cycle summaries are PRIOR to the target cycle. Prefer a timestamp-based
			// filter (robust when the target span has been archived and its raw messages no longer sit
			// in the main record); fall back to index-based (before the target's end id) when the target
			// span is still inline.
			const targetStartTs = Math.min(...cycleMessages.map(m => m.timestamp || 0).filter(Boolean));
			const byTimestamp = Number.isFinite(targetStartTs) && targetStartTs > 0;
			let targetIdx = -1;
			if (!byTimestamp && targetCycleEndMsgId) {
				targetIdx = all.findIndex(m => m.id === targetCycleEndMsgId);
				if (targetIdx === -1) {
					targetIdx = all.findIndex(m => m.id === (cycleMessages[0]?.id)); // fallback: span's first raw message.
				}
			}

			const prior = [];
			for (const m of all) {
				if (m.type !== "cycle_summary" || m.isSeed) continue;
				const isPrior = byTimestamp
					? (m.timestamp || 0) < targetStartTs
					: (targetIdx === -1 || all.indexOf(m) < targetIdx);
				if (isPrior) prior.push(m);
			}
			prior.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)); // chronological order.
			if (prior.length === 0) return "";

			const priorTokenBudget = Math.min(4000, Math.floor(budgetTokens * 0.5));
			const MAX_FULL = 3; // Reuse the MAX_DIRECT_CYCLE_SUMMARIES window for full-content prior summaries.
			// Newest summaries first; keep full content for the newest MAX_FULL, title-only for the rest.
			let usedTokens = 0;
			let fullCount = 0;
			const lines = [];
			for (let i = prior.length - 1; i >= 0; i--) {
				const m = prior[i];
				const title = m.title || "(untitled cycle)";
				const content = m.content || "";
				const isFull = fullCount < MAX_FULL;
				const line = isFull
					? `- ${title}: ${content}`
					: `- ${title}`;
				const lineTokens = this.ai.estimateTokens(line);
				if (!isFull || usedTokens + lineTokens <= priorTokenBudget) {
					lines.push(line);
					if (isFull) fullCount++;
					usedTokens += lineTokens;
				}
			}
			if (lines.length === 0) return "";
			return `\nPRIOR CYCLE CONTEXT (for continuity — do NOT repeat, only reference if relevant):\n` + lines.reverse().join("\n");
		};
		const priorCycleContext = buildPriorCycleContext();

		// Concise, standalone system prompt for the summarization task.
		// Replaces the full chat/agent system prompt (and tool schema) for this call.
		const summarizationSystemPrompt = `You are a summarization assistant. Summarize the given agent task cycle into the following XML format:
<title>A very concise, single-line, active-voice title summarizing the main outcome of the cycle (max 10 words)</title>
<summary>
Outline what the user requested, what implementation actions (file edits, creations, commands) the agent performed, and the final outcome/results. Keep the summary concise but descriptive of changes. Write the summary in the first person, as the agent.
</summary>

### Example:
---
<title>Analysis of the REST API implementation and performance</title>
<summary>
	User requested investigation into the performance of the REST API, and any technical advice on the resent througput issues.
	
	After analysis I found 2 processing bottlenecks (\`api_relay.mjs:createPost()\`, \`api_handler.go:commit_db()\`). and 1 display bug in index.html, caused by a CSS class typo.
	
	The display issue has been resolved, as has the frontend bottleneck (api_relay.mjs). The backend bottleneck(api_hanler.go) is still being addressed
</summary
---

Output only the XML. Do not use any tools.
${priorCycleContext}`;

		// Function to perform a single AI summarization call without reasoning overhead.
		// `extraSystemContext` (Phase 2.2) is appended to the system prompt — used by the chunked
		// path to give each chunk the cycle's summary-so-far (its own prior chunks' output).
		const runSummaryCall = async (contextText, extraSystemContext = "") => {
			const sanitizedText = sanitizeSurrogates(contextText);
			const prompt = `Here is the task cycle to summarize:\n${sanitizedText}`;

			let summaryResponse = "";
			await new Promise((resolve, reject) => {
				summarizationAI.chat(
					[{ role: "user", content: prompt }],
					{
						onUpdate: (response) => {
							summaryResponse = response;
						},
						onDone: () => resolve(),
						onError: (error) => reject(error),
					},
					summarizationSystemPrompt + (extraSystemContext ? `\n${extraSystemContext}` : ""),
					{ disableReasoning: true, noTools: true } // Disable reasoning + tool schema
				);
			});

			return summaryResponse;
		};
		let finalSummaryResponse = "";

		try {
			const fullContent = distilledTurns.join("\n\n");
			const estimated = this.ai.estimateTokens(fullContent);
			
			// Global progress indicator for both the single-call and chunked paths: persistent (duration 0)
			// until replaced — by the per-segment toasts (chunked path) or the short-lived completion toast
			// (single-call path). The chunked path's consolidation toast replaces it again mid-flight.
			window.modal.toast(`Compacting history`, 0);
			
			if (estimated <= budgetTokens) {
				// Fits easily in single context call
				finalSummaryResponse = await runSummaryCall(fullContent);
				window.modal.toast(`Compacting history`, 500);
			} else {
				// Large cycle: split turns into sequential chunks, summarize each chunk, then summarize the condensed chunks
				console.info(`[Cycle Summary] Large cycle (${estimated} est. tokens). Summarizing in chunks within ${budgetTokens} token budget.`);
				
				const chunks = [];
				let currentChunk = [];
				let currentTokens = 0;

				for (const turn of distilledTurns) {
					const turnTokens = this.ai.estimateTokens(turn);
					if (currentTokens + turnTokens > budgetTokens && currentChunk.length > 0) {
						chunks.push(currentChunk.join("\n\n"));
						currentChunk = [turn];
						currentTokens = turnTokens;
					} else {
						currentChunk.push(turn);
						currentTokens += turnTokens;
					}
				}
				if (currentChunk.length > 0) {
					chunks.push(currentChunk.join("\n\n"));
				}

				// Summarize each chunk. Phase 2.2 — each chunk (from the 2nd onward) is given the
				// cycle's summary-so-far (its own prior chunks' output) so the summarizer knows what
				// the cycle has covered up to this point, reducing drift between chunks.
				const intermediateSummaries = [];
				for (let i = 0; i < chunks.length; i++) {
					const progressContext = intermediateSummaries.length > 0
						? `\n(THIS CYCLE) SUMMARY SO FAR:\n${intermediateSummaries.join("\n\n")}`
						: "";
					
					window.modal.toast(`Compacting history, segment ${i+1} of ${chunks.length} ...`, 0);

					const chunkResp = await runSummaryCall(chunks[i], progressContext);
					const cleanChunk = chunkResp.trim();
					const sMatch = cleanChunk.match(/<summary>([\s\S]*?)<\/summary>/i);
					intermediateSummaries.push(`--- Phase ${i + 1} Summary ---\n${sMatch ? sMatch[1].trim() : cleanChunk}`);
				}

				// Final recursive consolidation — receives all intermediate summaries as its user message.
				window.modal.toast(`Compacting history`, 0);
				finalSummaryResponse = await runSummaryCall(intermediateSummaries.join("\n\n"));
				window.modal.toast(`Compacting history`, 500);
			}
		} catch (error) {
			console.error("Error during cycle summarization AI call:", error);
			window.modal.toast(`Error compacting history`);
			return null;
		}

		let cleanResponse = (finalSummaryResponse || "").trim();
		// Explicitly strip any thought blocks emitted by thinking models
		cleanResponse = cleanResponse.replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();
		cleanResponse = cleanResponse.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
		cleanResponse = cleanResponse.replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, '').trim();

		let title = "";
		let summary = "";
		const titleMatch = cleanResponse.match(/<title>([\s\S]*?)<\/title>/i);
		const summaryMatch = cleanResponse.match(/<summary>([\s\S]*?)<\/summary>/i);
		
		if (titleMatch) title = titleMatch[1].trim();
		if (summaryMatch) summary = summaryMatch[1].trim();
		
		if (!title && !summary) {
			summary = cleanResponse;
			title = summary.split(/[.\n]/)[0].trim();
		} else if (!title) {
			title = summary.split(/[.\n]/)[0].trim();
		} else if (!summary) {
			// If summary tag was missing or unclosed but title was extracted, strip title from text to get summary
			summary = cleanResponse.replace(/<title>[\s\S]*?<\/title>/i, '').replace(/<\/?summary>/gi, '').trim();
			if (!summary) summary = cleanResponse;
		}

		// Clean up any remaining residual XML tags in extracted summary
		summary = summary.replace(/<\/?summary>/gi, '').trim();

		// Hard-limit title: strip extraneous tags/quotes and cap at max 10 words
		if (title) {
			title = title.replace(/^["'«“]+|["'»”]+$/g, '').trim();
			const words = title.split(/\s+/).filter(Boolean);
			if (words.length > 10) {
				title = words.slice(0, 10).join(" ") + "...";
			}
		}

		return { title, summary };
	}

	_escapeHtml(text) {
		if (!text) return "";
		return text
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#039;");
	}

	async _runAgentLoop(userMessage, userMessageElement) {
		throw new Error("_runAgentLoop is retired and moved to Agent class");
	}

	_showTryAgainBanner(error) {
		if (this.haltBar) {
			this.haltBar.remove();
			this.haltBar = null;
		}

		const banner = document.createElement("div");
		banner.className = "agent-halt-bar try-again-banner";
		
		const providerName = this.aiProvider ? this.aiProvider.charAt(0).toUpperCase() + this.aiProvider.slice(1) : "AI Provider";
		const errorMessage = error.message || "Model currently experiencing high demand.";

		banner.innerHTML = `
			<ui-icon style="vertical-align: middle; margin-right: 8px; font-size: 16px;">history</ui-icon>
			<span class="halt-text"><b>${providerName}:</b> ${errorMessage}</span>
			<div class="halt-actions" style="display: flex; gap: 8px; align-items: center; margin-left: 12px;">
				<button class="try-again-btn theme-button primary" style="padding: 4px 10px; font-size: 11px; min-width: 80px; border-radius: var(--borderRadius); cursor: pointer; font-weight: 600; display: flex; align-items: center; gap: 4px;">
					<ui-icon style="font-size: 12px;">refresh</ui-icon> Try Again
				</button>
			</div>
		`;

		const tryAgainBtn = banner.querySelector(".try-again-btn");
		tryAgainBtn.onclick = () => {
			banner.remove();
			if (this.haltBar === banner) {
				this.haltBar = null;
			}
			this.promptEditor.setValue("please resume");
			this.generate();
		};

		this.chatContainer.append(banner);
		this.haltBar = banner;
	}

	async _finalizeModelMessage(fullResponse, forcedReason, callbacks, modelMessageId, responseBlock, sessionObj = null) {
		let finalizedResponse = fullResponse;
		if (forcedReason) {
			if (forcedReason === "tool_call_closed") {
				const closedIdx = finalizedResponse.indexOf("</tool_call>");
				if (closedIdx !== -1) {
					finalizedResponse = finalizedResponse.substring(0, closedIdx + 12);
				}
			} else if (forcedReason === "secondary_thought") {
				let lastIdx = -1;
				for (const tag of ["<thought>", "<think>", "<|channel>thought"]) {
					const idx = finalizedResponse.lastIndexOf(tag);
					if (idx > lastIdx) {
						lastIdx = idx;
					}
				}
				if (lastIdx !== -1) {
					finalizedResponse = finalizedResponse.substring(0, lastIdx).trim();
				}
			} else if (forcedReason === "secondary_tool_call") {
				const lastIdx = finalizedResponse.lastIndexOf("<tool_call");
				if (lastIdx !== -1) {
					finalizedResponse = finalizedResponse.substring(0, lastIdx).trim();
				}
			} else if (forcedReason === "repetition_loop") {
				// Detect the pattern again to find the exact length and count to truncate
				const rep = this._detectRepetition(finalizedResponse);
				if (rep.detected) {
					// Keep only the first occurrence of the repeating pattern
					const truncateLen = rep.pattern.length * (rep.count - 1);
					finalizedResponse = finalizedResponse.slice(0, finalizedResponse.length - truncateLen).trim();
				}
			}
		}

		// Extract thought and clean content (skip XML parsing/stripping if known reasoning model)
		const isReasoning = this.isKnownReasoningModel(sessionObj);
		let thoughtText = callbacks?.thought || "";
		let cleanText = finalizedResponse;

		if (!isReasoning) {
			const thoughtMatch = finalizedResponse.match(/<(?:thought|think)>([\s\S]*?)<\/(?:thought|think)>/i)
				|| finalizedResponse.match(/<\|channel\>thought\n([\s\S]*?)(?:<\|channel\>|$)/i);
			if (thoughtMatch && !thoughtText) {
				thoughtText = thoughtMatch[1].trim();
			}

			// Clean up XML tags from finalized text content
			cleanText = finalizedResponse
				.replace(/<(?:thought|think)>[\s\S]*?<\/(?:thought|think)>/gi, '')
				.replace(/<\|channel\>thought\n[\s\S]*?(?:<\|channel\>|$)/gi, '')
				.replace(/<tool_call\s+name=["']([^"']+)["']\s*>[\s\S]*?<\/tool_call>/gi, '')
				.replace(/<tool_call[\s\S]*?>/gi, '')
				.replace(/<\/tool_call>/gi, '')
				.trim();
		} else {
			cleanText = cleanText.trim();
		}

		const modelMessage = {
			id: modelMessageId,
			role: "model",
			type: "model",
			content: cleanText,
			diffStatuses: [],
			timestamp: Date.now()
		};
		if (thoughtText) {
			modelMessage.thought = thoughtText;
		}
		if (callbacks.totalThinkingMs !== undefined) {
			modelMessage.thoughtDurationMs = callbacks.totalThinkingMs;
		}
		if (callbacks.thoughtSignature) {
			modelMessage.thoughtSignature = callbacks.thoughtSignature;
		}
		if (callbacks.toolCalls && callbacks.toolCalls.length > 0) {
			modelMessage.toolCalls = callbacks.toolCalls.map(tc => {
				const sig = tc.thoughtSignature || tc.thought_signature || callbacks.thoughtSignature;
				return {
					...tc,
					...(sig ? { thoughtSignature: sig } : {})
				};
			});
		}
		if (callbacks.usageMetadata) {
			const candTokens = callbacks.usageMetadata.candidatesTokenCount || 0;
			const thoughtTokens = callbacks.usageMetadata.thoughtsTokenCount || 0;
			const totalOutput = candTokens + thoughtTokens;
			if (totalOutput > 0) {
				modelMessage.tokenCount = totalOutput;
			}
		}

		const targetSession = sessionObj || this.activeSession;
		const existingIndex = targetSession.messages.findIndex(m => m.id === modelMessage.id);
		if (existingIndex !== -1) {
			targetSession.messages[existingIndex] = modelMessage;
		} else {
			targetSession.messages.push(modelMessage);
		}
		targetSession.lastModified = Date.now();
		await workspaceClient.setSession(targetSession.id, targetSession);

		if (typeof responseBlock.finalize === 'function') {
			responseBlock.finalize(finalizedResponse, modelMessage);
		} else {
			responseBlock.innerHTML = this.messageRenderer.renderResponseContent(finalizedResponse, modelMessage, true, null, targetSession);
			this.messageRenderer.addCodeBlockButtons(responseBlock, modelMessage, targetSession);
		}

		if (forcedReason === "secondary_thought" || forcedReason === "secondary_tool_call" || forcedReason === "repetition_loop") {
			let alertContent = "";
			if (forcedReason === "repetition_loop") {
				alertContent = `⚠️ **Agent Loop Flag:** The model entered a repeating output loop. The stream was forcibly truncated to keep context clean.`;
			} else {
				const blockType = forcedReason === "secondary_thought" ? "thought" : "tool call";
				alertContent = `⚠️ **Agent Protocol Flag:** The model attempted to generate a secondary **${blockType}** block. The stream was forcibly truncated to enforce single-turn execution structure.`;
			}
			const alertMsg = {
				type: "system_message",
				content: alertContent,
				timestamp: Date.now()
			};
			targetSession.messages.push(alertMsg);
			if (this.activeSessionId === targetSession.id) {
				this.historyManager.appendMessageElement(alertMsg);
			}
			targetSession.lastModified = Date.now();
			await workspaceClient.setSession(targetSession.id, targetSession);
		}

		return finalizedResponse;
	}

	isKnownReasoningModel(session = null) {
		const targetSession = session || this.activeSession;
		const connId = targetSession?.connectionId || this.activeSession?.connectionId || AIConnections.defaultConnectionId;
		const activeAi = connId ? AIConnections.getInstance(connId) : this.ai;
		if (!activeAi) return false;
		const sessionThinking = targetSession?.thinkingLevel;
		const effectiveThinkingLevel = (sessionThinking && sessionThinking !== "auto")
			? sessionThinking
			: (activeAi?.config?.thinkingLevel || "medium");
		return !!(activeAi.supportsReasoning && effectiveThinkingLevel !== "off" && !targetSession?.disableReasoning);
	}

	_checkStreamingResponse(fullResponse, session = null) {
		if (!fullResponse) return { shouldAbort: false, reason: "" };


		// 3. Check for repeating output loops
		const repCheck = this._detectRepetition(fullResponse);
		if (repCheck.detected) {
			return { shouldAbort: true, reason: "repetition_loop" };
		}

		return { shouldAbort: false, reason: "" };
	}

	_detectRepetition(text, minPatternLen = 50, minRepeats = 3) {
		if (!text || text.length < minPatternLen * minRepeats) return { detected: false };

		const maxPatternLen = Math.floor(text.length / minRepeats);

		for (let len = minPatternLen; len <= maxPatternLen; len++) {
			const pattern = text.slice(-len);
			let count = 1;

			while (count < minRepeats) {
				const startIdx = text.length - (len * (count + 1));
				const prevSegment = text.slice(startIdx, startIdx + len);
				if (prevSegment === pattern) {
					count++;
				} else {
					break;
				}
			}

			if (count >= minRepeats) {
				return { detected: true, pattern: pattern, count: count };
			}
		}

		return { detected: false };
	}



	/**
	 * NEW METHOD: Updates or removes stale file context messages in the active session.
	 * @param {Array<Object>} staleFileContexts - Array of objects containing { message, liveContent, tabInfo }.
	 */
	_updateStaleContextFiles(staleFileContexts) {
		if (!this.activeSession) return;

		// Create a new array for messages to avoid issues with splice while iterating
		let updatedMessages = [...this.activeSession.messages];
		let changesMade = false;

		for (const staleItem of staleFileContexts) {
			const messageIndex = updatedMessages.findIndex(msg =>
				msg.type === "file_context" && msg.id === staleItem.message.id
			);

			if (messageIndex !== -1) {
				if (staleItem.liveContent !== null) {
					updatedMessages[messageIndex].content = staleItem.liveContent;
				} else {
					updatedMessages.splice(messageIndex, 1); // Remove if file is no longer available
				}
				changesMade = true;
			}
		}
		if (changesMade) {
			this.activeSession.messages = updatedMessages;
			this.activeSession.lastModified = Date.now(); // Update last modified timestamp
			// Just update the file bar, which is the only visual representation of file context.
			this.historyManager.populateFileBar();
			this._dispatchContextUpdate("context_files_updated"); // Dispatch event
		}
	}

	/**
	 * NEW METHOD: Checks if any file context messages in the current session are stale
	 * (i.e., their content no longer matches the live file on disk).
	 * If stale files are found, it presents a confirmation dialog to the user.
	 * Returns a Promise that resolves when the user has made a choice.
	 */
	async _checkForStaleContextFiles(originalPrompt) {
		if (this.agentMode) return true;
		if (!this.activeSession) return true;

		const staleFileContexts = [];
		for (const message of this.activeSession.messages) {
			if (message.type === "file_context" && message.filename) {
				try {
					// Use message.id, which holds the full path, to find the tab.
					const tabInfo = await this.ai._getTabSessionByPath(message.id);
					if (tabInfo && tabInfo.config.session) {
						const liveContent = tabInfo.config.session.getValue();
						if (liveContent !== message.content) {
							staleFileContexts.push({
								message,
								liveContent,
								tabInfo,
							});
						}
					} else {
						// File is no longer open or available, mark as stale for removal/update
						staleFileContexts.push({
							message,
							liveContent: null, // Indicates file not found/open
							tabInfo: null,
						});
					}
				} catch (e) {
					console.warn(`Error checking currency for file ${message.filename}:`, e);
					// Consider it stale if an error occurs fetching live content
					staleFileContexts.push({
						message,
						liveContent: null,
						tabInfo: null,
					});
				}
			}
		}

		if (staleFileContexts.length > 0) {
			this._setButtonsDisabledState(true); // Disable main buttons during interaction
			this._isProcessing = true; // Keep processing flag true

			const modifiedFiles = staleFileContexts.filter(f => f.liveContent !== null);
			const removedFiles = staleFileContexts.filter(f => f.liveContent === null);

			let message = `**Context Update Needed**\n\n`;
			if (modifiedFiles.length > 0) {
				message += `The following file(s) have been modified:\n`;
				modifiedFiles.forEach(stale => {
					message += `* \`${stale.message.filename}\`\n`;
				});
			}
			if (removedFiles.length > 0) {
				if (modifiedFiles.length > 0) message += `\n`;
				message += `The following file(s) are no longer open and will be removed from context:\n`;
				removedFiles.forEach(stale => {
					message += `* \`${stale.message.filename}\`\n`;
				});
			}
			message += `\nDo you want to apply these updates before proceeding?`;
			this._showContextStaleNotice(message);

			const userChoice = await new Promise(resolve => {
				this._contextStaleResolve = resolve;
			});

			if (userChoice === 'cancel') {
				// this.promptEditor.setValue(originalPrompt, -1); // Restore prompt - no longer needed as editor is not cleared yet
				this._isProcessing = false;
				this._setButtonsDisabledState(false);
				return false; // Signal to abort
			}
			if (userChoice === true) { // User chose to update
				this._updateStaleContextFiles(staleFileContexts);
			}
			// If userChoice is false, do nothing; the old context will be used.
			return true; // Signal to proceed
		}
		return true; // No stale files, proceed
	}
	/**
	 * Scans messages for sub-agent session IDs and permanently deletes their data.
	 * @param {Array} messages - The list of message objects.
	 */
	async deleteSubAgentsInMessages(messages) {
		if (!messages || !Array.isArray(messages)) return;
		for (const msg of messages) {
			if (msg.type === "user" && msg.content && msg.content.startsWith("[sub-agent:")) {
				const subId = msg.content.substring(11, msg.content.length - 1);
				try {
					// Stop the sub-agent if it is currently running
					const running = this.runningSessions?.get(subId);
					if (running && running.type === 'agent' && running.instance) {
						running.instance.stop("Sub-agent deleted from history");
					}
					// Cascade delete session files
					await this.sessionsManager._deleteSessionDataWithCascade(subId);
				} catch (e) {
					console.error("Failed to delete sub-agent session:", subId, e);
				}
			}
		}
	}

	async editMessage(messageId) {
		if (this._isProcessing) {
			console.warn("AI is currently processing another request. Please wait.");
			return;
		}

		if (!this.activeSession) return;

		const msgIndex = this.activeSession.messages.findIndex(m => m.id === messageId);
		if (msgIndex === -1) return;

		const userMessage = this.activeSession.messages[msgIndex];
		if (userMessage.type !== "user") return;

		const promptText = userMessage.content || "";

		// 1. Delete target turn and all subsequent turns and their sub-agents
		const deletedMessages = this.activeSession.messages.slice(msgIndex);
		await this.deleteSubAgentsInMessages(deletedMessages);

		this.activeSession.messages.splice(msgIndex);
		this.activeSession.lastModified = Date.now();
		await workspaceClient.setSession(this.activeSession.id, this.activeSession);

		// 2. Re-render the history so all following messages disappear from the screen
		this.historyManager.render();

		// 3. Update buttons and dispatch update
		this._setButtonsDisabledState(this._isProcessing);
		this._dispatchContextUpdate("edit_prompt");

		// 4. Copy prompt text into editor and focus
		if (this.promptEditor) {
			this.promptEditor.setValue(promptText, -1);
			this.promptEditor.focus();
		}
	}

	async replayMessage(messageId) {
		if (this._isProcessing) {
			console.warn("AI is currently processing another request. Please wait.")
			return;
		}

		if (!this.activeSession) return;

		const msgIndex = this.activeSession.messages.findIndex(m => m.id === messageId);
		if (msgIndex === -1) return;

		const targetMsg = this.activeSession.messages[msgIndex];
		let promptIndex = msgIndex;
		let promptUserMessage = null;

		if (targetMsg.type === "user") {
			promptIndex = msgIndex;
			promptUserMessage = targetMsg;
		} else if (targetMsg.type === "model" || targetMsg.type === "error") {
			// Locate the preceding user prompt or tool_response that triggered this model turn
			for (let i = msgIndex - 1; i >= 0; i--) {
				const m = this.activeSession.messages[i];
				if (m.type === "user" || m.type === "tool_response") {
					promptIndex = i;
					if (m.type === "user") {
						promptUserMessage = m;
					}
					break;
				}
			}
		}

		// 1. Delete all turns AFTER the triggering prompt (including the target model response if replaying from a model turn)
		const deletedMessages = this.activeSession.messages.slice(promptIndex + 1);
		await this.deleteSubAgentsInMessages(deletedMessages);

		this.activeSession.messages.splice(promptIndex + 1);
		this.activeSession.lastModified = Date.now();
		await workspaceClient.setSession(this.activeSession.id, this.activeSession);

		// 2. Re-render the history so all following messages disappear from the screen
		this.historyManager.render();

		// 3. Trigger the generation turn using the remaining history!
		this._unsentPromptBuffer = null;
		this._isProcessing = true;
		this._setButtonsDisabledState(true);

		if (this.agentMode) {
			const promptElement = promptUserMessage ? this.conversationArea.querySelector(`[data-message-id="${promptUserMessage.id}"]`) : null;
			this.activeAgent = new Agent(this, this.activeSession, this.ai);
			await this.activeAgent.run(promptUserMessage, promptElement);
			this.activeAgent = null;
			return;
		}

		// Standard Chat mode:
		const fileBarContainer = this.panel.querySelector('.ai-filebar-container');
		const fileBarHeight = fileBarContainer ? fileBarContainer.offsetHeight : 0;
		const availableHeightForResponse = this.conversationArea.clientHeight - (fileBarHeight + 16);

		const modelMessageId = crypto.randomUUID();
		const responseBlock = this.historyManager.createStreamingBlock(modelMessageId, "model", this.activeSessionId);
		this._startGlow(this.activeSessionId);
		this.conversationArea.append(responseBlock);
		responseBlock.style.minHeight = `${Math.max(50, availableHeightForResponse)}px`;

		const userMessageElement = this.conversationArea.querySelector(`[data-message-id="${messageId}"]`);
		if (userMessageElement) {
			const PADDING_FROM_TOP = 8;
			this.conversationArea.scrollTop = userMessageElement.offsetTop - fileBarHeight - PADDING_FROM_TOP;
		}

		const callbacks = {
			onUpdate: (fullResponse, updateData = null) => {
				const toolCalls = updateData?.toolCalls ?? callbacks.toolCalls;
				const thought = updateData?.thought ?? callbacks.thought;
				const isThinking = updateData?.isThinking ?? callbacks.isThinking;
				if (toolCalls && toolCalls.length > 0) {
					this._startGlow(this.activeSessionId);
				} else {
					this._stopGlow(this.activeSessionId);
				}
				const shouldScroll = this._shouldAutoScroll();
				responseBlock.updateContent(fullResponse, false, toolCalls, thought, isThinking);
				if (shouldScroll && this.conversationArea) {
					this.scrollToBottom(true);
				}
				this._notifyRemoteStream(this.activeSessionId, modelMessageId, fullResponse, updateData, "update");
			},
			onDone: async (fullResponse) => {
				this._stopGlow(this.activeSessionId);
				const modelMessage = { id: modelMessageId, role: "model", type: "model", content: fullResponse, diffStatuses: [], timestamp: Date.now() };
				if (callbacks.thought) {
					modelMessage.thought = callbacks.thought;
				}
				if (callbacks.totalThinkingMs !== undefined) {
					modelMessage.thoughtDurationMs = callbacks.totalThinkingMs;
				}
				if (callbacks.thoughtSignature) {
					modelMessage.thoughtSignature = callbacks.thoughtSignature;
				}
				if (callbacks.toolCalls && callbacks.toolCalls.length > 0) {
					modelMessage.toolCalls = callbacks.toolCalls.map(tc => {
						const sig = tc.thoughtSignature || tc.thought_signature || callbacks.thoughtSignature;
						return {
							...tc,
							...(sig ? { thoughtSignature: sig } : {})
						};
					});
				}
				if (callbacks.usageMetadata) {
					const candTokens = callbacks.usageMetadata.candidatesTokenCount || 0;
					const thoughtTokens = callbacks.usageMetadata.thoughtsTokenCount || 0;
					const totalOutput = candTokens + thoughtTokens;
					if (totalOutput > 0) {
						modelMessage.tokenCount = totalOutput;
					}
				}
				this.activeSession.messages.push(modelMessage);
				this.historyManager.addInteractionToLastUserMessage(promptUserMessage);
				this.activeSession.lastModified = Date.now();
				await workspaceClient.setSession(this.activeSession.id, this.activeSession);

				responseBlock.finalize(fullResponse, modelMessage);

				// NEW: Chat-mode output checks for diff blocks
				if (!this.agentMode) {
					const diffBlocks = responseBlock.querySelectorAll("pre[data-original-diff-content]");
					if (diffBlocks.length > 0) {
						let anyFailed = false;
						let failedFilename = "";
						let failedPath = "";
						
						for (let index = 0; index < diffBlocks.length; index++) {
							const pre = diffBlocks[index];
							const rawDiff = pre.dataset.originalDiffContent;
							if (!rawDiff) continue;

							const targetPathMatch = rawDiff.match(/^\+\+\+ b\/(.+)$/m) || rawDiff.match(/^\+\+\+ (.+)$/m);
							if (!targetPathMatch || !targetPathMatch[1]) continue;

							const targetPath = targetPathMatch[1];
							let tab = await this.ai._getTabSessionByPath(targetPath);
							if (!tab) {
								const fileData = this.ai._findFileByPath(targetPath);
								if (fileData && window.ui && window.ui.fileList && window.ui.fileList.open) {
									await window.ui.fileList.open(fileData);
									tab = await this.ai._getTabSessionByPath(fileData.path);
								}
							}

							let currentContent = "";
							if (tab && tab.config && tab.config.session) {
								currentContent = tab.config.session.getValue();
							} else {
								// Fallback: try looking in file_context from history
								let contextContent = null;
								const normalizedTargetPath = targetPath.startsWith('/') ? targetPath.substring(1) : targetPath;
								for (let i = this.activeSession.messages.length - 1; i >= 0; i--) {
									const msg = this.activeSession.messages[i];
									if (msg.type === "file_context" && msg.id) {
										const normalizedMsgId = msg.id.startsWith('/') ? msg.id.substring(1) : msg.id;
										if (normalizedMsgId === normalizedTargetPath || normalizedMsgId.endsWith(normalizedTargetPath)) {
											contextContent = msg.content;
											break;
										}
									}
								}
								if (contextContent !== null) {
									currentContent = contextContent;
								}
							}

							const testMergedContent = DiffHandler.applyAIResponseDiff(currentContent, rawDiff);
							if (testMergedContent === null) {
								anyFailed = true;
								failedPath = targetPath;
								failedFilename = targetPath.split('/').pop();
								break;
							} else if (this.forgivenessMode) {
								// Chat+forgiveness mode: Successful merge commits directly to the current file buffer (Ace session)
								if (tab && tab.config && tab.config.session) {
									const filePathForBackup = tab.config.path;
									let backupId = "";
									const activeSession = this.activeSession;
									const existingBackups = (activeSession?.modifiedFiles && activeSession.modifiedFiles[filePathForBackup]) || [];
									const milestoneTs = activeSession?.lastMilestoneTimestamp || 0;
									const currentMilestoneBackup = existingBackups.length > 0 && existingBackups[existingBackups.length - 1].timestamp >= milestoneTs
										? existingBackups[existingBackups.length - 1]
										: null;

									if (currentMilestoneBackup) {
										backupId = currentMilestoneBackup.backupId;
									} else {
										try {
											const actId = modelMessage.id || activeSession?.id || "default";
											backupId = await AgentBackup.create(filePathForBackup, currentContent, actId);
											
											if (activeSession) {
												activeSession.modifiedFiles = activeSession.modifiedFiles || {};
												if (!activeSession.modifiedFiles[filePathForBackup]) {
													activeSession.modifiedFiles[filePathForBackup] = [];
												}
												activeSession.modifiedFiles[filePathForBackup].push({
													backupId: backupId,
													timestamp: Date.now(),
													sourceId: actId
												});
											}
										} catch (e) {
											console.error("[ChatDiff] Failed to create backup:", e);
										}
									}

									// Commit merged content to current editor buffer (without saving)
									const session = tab.config.session;
									const doc = session.getDocument();
									const lastRow = doc.getLength() - 1;
									const lastCol = doc.getLine(lastRow).length;
									const Range = (window.ace.require ? window.ace.require("ace/range").Range : null) || window.ace.Range;
									const fullRange = new Range(0, 0, lastRow, lastCol);
									session.replace(fullRange, testMergedContent);
									
									// Enable diff review tracking vs current buffer
									tab.config.viewMode = "diff";
									tab.config.backupId = backupId;
									
									// Mark as applied in modelMessage and update apply button UI
									modelMessage.diffStatuses[index] = true;
									
									const applyBtn = pre.querySelector("ui-button:not(.expand-collapse-button)");
									if (applyBtn) {
										applyBtn.classList.remove("diff-apply-failed");
										applyBtn.classList.add("diff-apply-success");
										applyBtn.icon = "done";
										applyBtn.title = "Diff applied successfully!";
									}

									// Focus and Redraw (activates split diff view automatically)
									tab.click();

									this.historyManager.addMessage({
										type: "system_message",
										content: `Diff successfully applied to **${targetPath}** in Forgiveness Mode. Remember to save the file.`,
										timestamp: Date.now(),
									});
								}
							}
						}

						if (anyFailed) {
							// Notify user of failed merge and ask for choice
							const choice = await window.modal.confirm(
								`The generated diff for <strong>${failedFilename}</strong> could not be applied automatically. Would you like to review it manually or retry?`,
								"Diff Application Failed",
								["Manual Review", "Retry"]
							);
							if (choice === false) { // "Retry" is second button (resolves to false)
								this.promptEditor.setValue(`your diff for ${failedPath} could not be applied, please try again`);
								this.generate();
							}
						} else if (this.forgivenessMode) {
							// Update IndexedDB to persist the updated diffStatuses and backup references
							await workspaceClient.setSession(this.activeSession.id, this.activeSession);
						}
					}
				}

			this._dispatchContextUpdate("append_model");

			this._notifyRemoteStream(this.activeSessionId, modelMessageId, fullResponse, null, "done");
			this._isProcessing = false;
			this._setButtonsDisabledState(false);
		},
		onError: async (error) => {
			this._stopGlow(this.activeSessionId);
			responseBlock.style.minHeight = '';
			if (typeof responseBlock.updateContent === 'function') {
				responseBlock.updateContent(`Error: ${error.message}`);
			} else {
				responseBlock.innerHTML = `Error: ${error.message}`;
			}
			console.error(`Error calling ${this.ai.config.model} API:`, error);

			const errorMessage = {
				id: modelMessageId,
				role: "error",
				type: "error",
				content: `Error: ${error.message}`,
				timestamp: Date.now(),
				diffStatuses: [],
			};
			this.activeSession.messages.push(errorMessage);
			this.activeSession.lastModified = Date.now();
			await workspaceClient.setSession(this.activeSession.id, this.activeSession);

			this._dispatchContextUpdate("append_error");

			this._notifyRemoteStream(this.activeSessionId, modelMessageId, error.message, null, "error", error.message);
			this._isProcessing = false;
			this._setButtonsDisabledState(false);
		},
			onContextRatioUpdate: (ratio) => {},
		};

		const messagesForAI = this.historyManager.prepareMessagesForAI();
		const systemPrompt = await this.getSystemPrompt();
		this.ai.chat(messagesForAI, callbacks, systemPrompt, this.activeSession); // Pass session so per-session thinkingLevel override applies.
	}

	/**
	 * Loads the master (global) command allow/block policy from localStorage.
	 * Tolerates the legacy { whitelist, blacklist } shape.
	 * @returns {{ allow: any[], block: any[] }}
	 */
	static _loadCommandPolicy() {
		try {
			const raw = localStorage.getItem("aiCommandPolicy");
			if (!raw) return { allow: [], block: [] };
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object") return { allow: [], block: [] };
			return {
				allow: Array.isArray(parsed.allow) ? parsed.allow : (Array.isArray(parsed.whitelist) ? parsed.whitelist : []),
				block: Array.isArray(parsed.block) ? parsed.block : (Array.isArray(parsed.blacklist) ? parsed.blacklist : [])
			};
		} catch (e) {
			return { allow: [], block: [] };
		}
	}

	/**
	 * Persists the master (global) command policy to localStorage and updates
	 * the in-memory config.
	 * @param {{ allow?: any[], block?: any[] }} policy
	 */
	saveCommandPolicy(policy) {
		this.config.commandPolicy = policy || { allow: [], block: [] };
		try {
			localStorage.setItem("aiCommandPolicy", JSON.stringify(this.config.commandPolicy));
		} catch (e) { /* storage unavailable */ }
	}

	async loadSettings() {
		const storedProvider = localStorage.getItem("aiProvider")
		const supportedProviders = ["gemini", "llamacpp", "ollama", "claude"];
		if (storedProvider && supportedProviders.includes(storedProvider)) {
			this.aiProvider = storedProvider
		}

		// NEW: System prompt config is now loaded in init via _loadSystemPromptConfig()
		// to ensure it happens after workspace data is available in main.js.
		// The values will be correctly picked up from app/workspace objects.

		// Load summarization settings
		const storedSummarizeThreshold = localStorage.getItem("summarizeThreshold")
		if (storedSummarizeThreshold !== null) {
			this.config.summarizeThreshold = parseInt(storedSummarizeThreshold)
		}
		const storedSummarizeTargetPercentage = localStorage.getItem("summarizeTargetPercentage")
		if (storedSummarizeTargetPercentage !== null) {
			this.config.summarizeTargetPercentage = parseInt(storedSummarizeTargetPercentage)
		}

		const storedDefaultAgentMode = localStorage.getItem("defaultAgentMode");
		if (storedDefaultAgentMode !== null) {
			this.config.defaultAgentMode = storedDefaultAgentMode === "true";
		} else {
			this.config.defaultAgentMode = false;
		}

		const storedDefaultPlanningMode = localStorage.getItem("defaultPlanningMode");
		if (storedDefaultPlanningMode !== null) {
			this.config.defaultPlanningMode = storedDefaultPlanningMode === "true";
		} else {
			this.config.defaultPlanningMode = true;
		}

		const storedAgentMode = localStorage.getItem("aiAgentMode");
		if (storedAgentMode !== null) {
			this.agentMode = storedAgentMode === "true";
		}

		const storedForgivenessMode = localStorage.getItem("aiForgivenessMode");
		if (storedForgivenessMode !== null) {
			this.config.defaultForgivenessMode = storedForgivenessMode === "true";
			this.forgivenessMode = storedForgivenessMode === "true";
		} else {
			this.config.defaultForgivenessMode = false;
			this.forgivenessMode = false;
		}

		const storedOpenEditsForReview = localStorage.getItem("defaultOpenEditsForReview");
		if (storedOpenEditsForReview !== null) {
			this.config.defaultOpenEditsForReview = storedOpenEditsForReview !== "false";
			this.openEditsForReview = storedOpenEditsForReview !== "false";
		} else {
			this.config.defaultOpenEditsForReview = true;
			this.openEditsForReview = true;
		}

		const storedFormatOnAgentSave = localStorage.getItem("formatOnAgentSave");
		if (storedFormatOnAgentSave !== null) {
			this.config.formatOnAgentSave = storedFormatOnAgentSave === "true";
		} else {
			this.config.formatOnAgentSave = false;
		}

		const storedMaxSubAgents = localStorage.getItem("maxSubAgents");
		if (storedMaxSubAgents !== null) {
			this.config.maxSubAgents = parseInt(storedMaxSubAgents);
		}

		const storedDefaultAllowSubAgents = localStorage.getItem("defaultAllowSubAgents");
		if (storedDefaultAllowSubAgents !== null) {
			this.config.defaultAllowSubAgents = storedDefaultAllowSubAgents === "true";
		} else {
			this.config.defaultAllowSubAgents = true;
		}

		const storedDefaultAllowRunCommand = localStorage.getItem("defaultAllowRunCommand");
		if (storedDefaultAllowRunCommand !== null) {
			this.config.defaultAllowRunCommand = storedDefaultAllowRunCommand === "true";
		} else {
			this.config.defaultAllowRunCommand = true;
		}

		const storedDefaultSandboxCommands = localStorage.getItem("defaultSandboxCommands");
		if (storedDefaultSandboxCommands !== null) {
			this.config.defaultSandboxCommands = storedDefaultSandboxCommands === "true";
		} else {
			this.config.defaultSandboxCommands = true; // default ON
		}

		// Master command allow/block policy (global, program-level rules)
		this.config.commandPolicy = AIManager._loadCommandPolicy();
	}
}

export default new AIManager()
