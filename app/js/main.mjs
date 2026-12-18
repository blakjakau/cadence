import prettier from "https://unpkg.com/prettier@2.8.8/esm/standalone.mjs"
import parserBabel from "https://unpkg.com/prettier@2.8.8/esm/parser-babel.mjs"
import parserHtml from "https://unpkg.com/prettier@2.8.8/esm/parser-html.mjs"
import parserCss from "https://unpkg.com/prettier@2.8.8/esm/parser-postcss.mjs"
import workspaceClient from "./workspace-client.mjs"

import {
	getIconForFileName, addStylesheet, buildPath, clone, isElement, isFunction, isNotNull,
	isset, readAndOrderDirectory, readAndOrderDirectoryRecursive, sortOnName,
	extractFilenameAtColumn, findFileMatchesInIndex,
} from "./elements/utils.mjs"
import ui from "./ui-main.mjs" // Assuming ui-main.mjs handles its own import of Modal via elements.mjs
import {
	Modal, ActionBar, Block, Button, ContentFill, CounterButton, Element, Effects, Effect,
	FileItem, FileList, Icon, Inline, Input, Inner, MediaView, Panel, Ripple, TabBar, TabItem,
	View, Menu, MenuItem, FileUploadList, actionBars, promptSaveFile, promptAddFolder,
} from "./elements.mjs"
import { observeFile, unobserveFile } from "./fileSystemObserver.mjs"
import conduitClient from "./conduit-client.mjs?v=1778190000000"
import syntaxValidator from "./syntax-validator.mjs"
import aiManager from "./ai-manager.mjs"
import remoteService from "./remote-service.mjs"
import terminalSync from "./terminal-sync.mjs"

function updateIndexerStatus(data) {
	const el = document.getElementById('indexer_status');
	if (el && data) {
		const size = data.size || "0 KB";
		const roots = data.roots || [];
		el.textContent = `Index ready (Size: ${size})`;
		el.title = `Roots:\n${roots.join('\n')}`;
	}
}

async function updateDBStatus() {
	const el = document.getElementById('db_status');
	if (!el) return;
	try {
		const stats = await workspaceClient.getDBStats();
		if (stats) {
			let text = `DB: ${stats.sizeFormatted}`;
			if (stats.freePageBytes > 0) {
				text += ` (${stats.freePageFormatted} free)`;
			}
			el.textContent = text;
			el.title = `Embedded Session Database (bbolt)\nLocation: ${stats.path}\nSize on disk: ${stats.sizeFormatted} (${stats.sizeBytes.toLocaleString()} bytes)\nFreelist for reuse: ${stats.freePageFormatted}\nActive sessions: ${stats.sessionCount}\nWorkspaces: ${stats.workspaceCount}\n\nClick to view chat history.`;
			if (!el._hasClickHandler) {
				el._hasClickHandler = true;
				el.addEventListener('click', () => {
					if (window?.ui?.aiManager?.historyButton) {
						window.ui.aiManager.historyButton.click();
					}
				});
			}
		}
	} catch (e) {
		// Silently ignore if not ready
	}
}

// Keep DB status fresh
setInterval(updateDBStatus, 60000);

conduitClient.on('indexer_status', (msg) => {
	updateIndexerStatus(msg.data);
});

conduitClient.on('write', (msg) => {
	if (msg && msg.path && !msg.error) {
		fileList?.addFileToIndex?.(msg.path);
	}
});

conduitClient.on('connect', () => {
	if (workspace && workspace.folders && workspace.folders.length > 0) {
		conduitClient.wsSetActiveRoots(workspace.folders).catch(e => console.warn(e));
	}
	conduitClient.wsGetIndexerStatus().then(res => {
		if (!res.error) {
			updateIndexerStatus(res.data);
		}
	}).catch(e => console.warn("Could not get initial index status:", e));

	updateDBStatus();

	// Proactively check for external modifications on all open tabs
	const checkTabs = [...(leftTabs?.tabs || []), ...(rightTabs?.tabs || [])];
	const checkPromises = [];
	for (const tab of checkTabs) {
		const path = tab.config.handle;
		if (!path || tab.config.mode?.mode === "media" || path === "plan_tasks") continue;

		const p = conduitClient.wsRead(path, 1, 1).then(res => {
			if (res && res.modTime && tab.config.modTime && res.modTime !== tab.config.modTime) {
				tab.config.fileModified = true;
				tab.changed = true;

				const fileItem = fileList.find(path);
				if (fileItem && fileItem.length > 0) {
					fileItem[0].changed = true;
				}

				const targetTabs = tab.config.side === "right" ? rightTabs : leftTabs;
				if (tab === targetTabs.activeTab) {
					ui.showFileModifiedNotice(tab, tab.config.side);
				}
			}
		}).catch(e => console.warn(`Error checking external changes for ${path}:`, e));
		checkPromises.push(p);
	}
	if (checkPromises.length > 0) {
		Promise.allSettled(checkPromises).then(() => {
			if (ui.checkGlobalFileModifiedNotice) {
				ui.checkGlobalFileModifiedNotice();
			}
		});
	}
});

const canPrettify = {
	"ace/mode/javascript": { name: "babel", plugins: [parserBabel] },
	"ace/mode/json": { name: "json", plugins: [parserBabel] },
	"ace/mode/html": { name: "html", plugins: [parserHtml] },
	"ace/mode/css": { name: "css", plugins: [parserCss] },
}

function sleep(ms) {
	return new Promise((accept, reject) => {
		setTimeout(accept, ms)
	})
}
function safeString(string) {
	return string.replace(/\ /g, "-").replace(/[^A-Za-z0-9\-]/g, "")
}

if (terminalSync.isStandalone) {
	document.body.classList.add("terminal-standalone")
}
ui.create()
window.ui = ui
window.modal = Modal // Assign the singleton instance
window.terminalSync = terminalSync
if (terminalSync.isStandalone) {
	// Prevent AI session state from leaking back to the original window via
	// BroadcastChannel. The AI manager singleton is created at import time;
	// closing its channel here stops any cross-window AI sync.
	try {
		const sm = aiManager.sessionsManager
		if (sm?.broadcastChannel) {
			sm.broadcastChannel.close()
			sm.broadcastChannel = null
		}
	} catch (e) { /* ignore */ }
} else {
	remoteService.init(aiManager)
}

// Phase 2: boot an attach if the URL carries `?attach=<ptyKey>` (split-to-window
// / reload-recover). The terminal manager joins the existing PTY and the backend
// streams its scrollback ring, so the shell state survives the new window.
{
	const attachKey = new URLSearchParams(location.search).get("attach")
	const isStandalone = terminalSync.isStandalone
	if (attachKey && window.terminalManager?.bootAttach) {
		window.terminalManager.bootAttach(attachKey)
	}
	if (isStandalone) {
		const dr = document.getElementById("drawer")
		if (dr) { dr.style.top = "0"; dr.style.height = "100%"; dr.style.bottom = "0" }
	}
}
window.code = {
	version: (() => {
		const last = "0.8.0"
		fetch("/version.json")
			.then(async (response) => {
				if (response.ok) {
					const version = await response.json()
					if (version.appName && version.version) {
						window.code = { ...window.code, ...version }
					}
				}
			})
			.catch((e) => console.warn("Failed to fetch version.json", e))
		return last
	})(),
}

const leftEdit = ui.leftEdit
const rightEdit = ui.rightEdit
const leftMedia = ui.leftMedia
const rightMedia = ui.rightMedia

const installer = ui.installer
const fileActions = ui.fileActions
const fileList = ui.fileList
const filesPanel = ui.files
const leftTabs = ui.leftTabs
const rightTabs = ui.rightTabs
const prettify = document.querySelector("#prettier")

const app = {
	folders: [],
	workspaces: [],
	sessionOptions: null,
	rendererOptions: null,
	enableLiveAutocompletion: null,
	keyboardHandler: null,
	darkmode: "system",
	aiConfig: {},
	systemPromptConfig: {}, // NEW: For generic system prompt settings
}

const workspace = {
	id: "default",
	name: "default",
	folders: [],
	ignorePaths: [".git", ".modules", "node_modules", "dist", "build"],
	files: [],
	sidebarPanelWidths: {},
	scratchpad: "",
	// REMOVED: promptHistory: [], // This will be stored per AI session now
	aiConfig: {},
	systemPromptConfig: {}, // NEW: For generic system prompt settings
	// NEW: AI session metadata and active session ID
	aiSessionsMetadata: [], // Array of {id, name, createdAt, lastModified}
	activeAiSessionId: null, // The ID of the currently active AI session
}

// workspace state managment
let workspaceUnloading = false
let isOpeningWorkspace = false
let restoreInProgress = false
let restoreWaitingForConnect = false


// window.showSettings = ui.showSettings
window.app = app
window.workspace = workspace

const fileOpen = new Button("Add Folder to Workspace")
// Removed manual fileAccess/Restore buttons for Conduit migration

window.ui.commands = {
	byKeys: {},
	byName: {},
	add(command) {
		if (command && command.name && "function" == typeof command.exec) {
			switch (command.target) {
				case "editor":
					//register with ACE editor
					const targetEditors = window.editors || [leftEdit, rightEdit];
					targetEditors.forEach(editor => {
						if (editor && editor.id !== "ai-prompt-editor") {
							editor.commands.addCommand({
								name: command.name,
								bindKey: command.bindKey,
								exec: command.exec,
							})
						}
					})
					break
				case "app":
				default:
					// register with ui
					if (command.bindKey) {
						if (command.bindKey.mac) {
							const win = command.bindKey.win
							const mac = command.bindKey.mac

							command.bindKey = win
							if (window.navigator.userAgent.toLowerCase().includes("os x")) {
								command.bindKeyAlt = mac
							}
						}
					}

					if (command.name in this.byName) {
						console.warn(command.name, "already registered, removing existing")
						if (this.byName[command.name].bindKey) {
							if (this.byKeys[command.bindKey] == command.name) {
								delete this.byKeys[command.bindKey]
							}
							if (this.byKeys[command.bindKeyAlt] == command.name) {
								delete this.byKeys[command.bindKeyAlt]
							}
						}
						delete this.byName[command.name]
					}
					this.byName[command.name] = command

					if (command.bindKey) {
						command.bindKey = command.bindKey
							.toLowerCase()
							.replace(/command/g, "meta")
							.replace(/option/g, "alt")
							.replace(/\+/g, "-")
						this.byKeys[command.bindKey] = command.name
					}
					if (command.bindKeyAlt) {
						command.bindKeyAlt = command.bindKeyAlt
							.toLowerCase()
							.replace(/command/g, "meta")
							.replace(/option/g, "alt")
							.replace(/\+/g, "-")
						this.byKeys[command.bindKeyAlt] = command.name
					}

					break
			}
		} else {
			console.warn("Invalid command definition", command)
		}
	},
	exec(commandName, args) {
		if (commandName in this.byName) {
			this.byName[commandName].exec(args)
		}
	},
	bindToDocument() {
		if (this.boundToDocument) return
		if (this.boundToDocument) return
		document.addEventListener(
			"keydown",
			(e) => {
				const skipKeys = {
					ControlLeft: true,
					ShiftLeft: true,
					AltLeft: true,
					AltRight: true,
					ShiftRight: true,
					ControlRight: true,
					MetaLeft: true,
				}

				const ctrl = e.ctrlKey,
					shift = e.shiftKey,
					alt = e.altKey,
					meta = e.metaKey

				const cancelEvent = (e, bound) => {
					e.preventDefault()
					e.stopPropagation()
				}
				if (e.code in skipKeys) {
					return
				}

				// build a key code string from this event
				const bindKey = (
					(ctrl ? "ctrl-" : "") +
					(shift ? "shift-" : "") +
					(alt ? "alt-" : "") +
					(meta ? "meta-" : "") +
					e.code.replace(/(Key|Digit)/, "")
				).toLowerCase()

				if (bindKey in this.byKeys) {
					if (bindKey !== "escape") cancelEvent(e, bindKey)
					this.exec(this.byKeys[bindKey])
				}
			},
			{ capture: true }
		)
		this.boundToDocument = true
	},
}

window.ui.commands.bindToDocument()

const getSuggestedStartDirectory = async () => {
	const activeTab = currentTabs?.activeTab

	// 1. From active tab's project folder (for existing files like Save As)
	if (activeTab?.config?.folder) {
		return activeTab.config.folder
	}

	// 2. From last used project folder (for new files)
	const lastUsed = localStorage.getItem('lastUsedProjectFolder');
	if (lastUsed && workspace.folders?.includes(lastUsed)) {
		return lastUsed;
	}

	// 3. From a sibling tab's folder
	for (const tab of currentTabs?.tabs || []) {
		if (tab.config?.folder) {
			return tab.config.folder
		}
	}

	// 4. From a tab in the other panel
	const otherTabs = currentTabs === leftTabs ? rightTabs : leftTabs
	for (const tab of otherTabs?.tabs || []) {
		if (tab.config?.folder) {
			return tab.config.folder
		}
	}

	// 5. From any open folder in the workspace
	if (workspace.folders?.length > 0) {
		return workspace.folders[0]
	}

	return null // Fallback to default behavior
}

// Global helpers to suppress external file change notices temporarily during write/delete operations
ui.suppressFileChangeNotice = (path, duration = 5000) => {
	unobserveFile(path)
	const allOpenTabs = [...(leftTabs?.tabs || []), ...(rightTabs?.tabs || [])]
	const tab = allOpenTabs.find(t => t.config?.handle === path || t.config?.path === path)
	if (tab) {
		tab.config.ignoreNextNotify = true
		if (tab.config._ignoreTimeout) {
			clearTimeout(tab.config._ignoreTimeout)
		}
		tab.config._ignoreTimeout = setTimeout(() => {
			tab.config.ignoreNextNotify = false
			delete tab.config._ignoreTimeout
		}, duration)
	}
}

ui.resumeFileChangeNotice = (path) => {
	observeFile(path, onFileModified)
}

const saveFile = async (tab) => {
	const path = tab.config.handle
	if (!path || tab.config.mode?.mode === "media") return
	const text = tab.config.session.getValue()

	ui.suppressFileChangeNotice(path, 5000)
	try {
		const base64Content = btoa(unescape(encodeURIComponent(text)))
		const response = await conduitClient.wsWrite(path, base64Content)
		if (response && response.modTime) {
			tab.config.modTime = response.modTime
		}
		if (response && response.fullPath) {
			tab.config.fullPath = response.fullPath
		}
		if (response && response.size !== undefined) {
			tab.config.size = response.size
		}
		
		if (tab.config.session) {
			tab.config.session.baseValue = text
		}
		tab.config.fileModified = false
		tab.changed = false

		if (window.ui && window.ui.clearAgentEdits) {
			window.ui.clearAgentEdits(path)
		}

		// Refresh/hide the notice bar immediately after save
		const side = tab.config.side
		const holder = side === "left" ? window.ui?.leftHolder : window.ui?.rightHolder
		if (holder && holder.updateNoticeBar) {
			holder.updateNoticeBar(tab)
		}
		
		if (window.ui && window.ui.checkGlobalFileModifiedNotice) {
			window.ui.checkGlobalFileModifiedNotice()
		}
	} catch (error) {
		console.error("Error saving file:", error)
		window.modal.notice(`Failed to save ${path}:<br><small>${error.message}</small>`, "Save Error")
	} finally {
		ui.resumeFileChangeNotice(path)
	}
}
window.saveFileTab = saveFile;

const saveAppConfig = async () => {
	app.sessionOptions = ui.leftEdit.session.getOptions()
	app.rendererOptions = ui.leftEdit.renderer.getOptions()
	app.enableLiveAutocompletion = ui.leftEdit.$enableLiveAutocompletion
	app.keyboardHandler = ui.leftEdit.getOption("keyboardHandler") || "ace/keyboard/sublime"
	delete app.sessionOptions.mode // don't persist the mode, that's dumb
	delete app.folders //app.folders = workspace.folders

	// ensure that the app config has links to the current workspace name
	if (app.workspaces.indexOf(workspace.id) == -1) {
		app.workspaces.push(workspace.id)
	}
	app.workspace = workspace.id

	// updateWorkspaceSelectors()

	await workspaceClient.setAppConfig(app)
	console.debug("saved", app)
}
window.saveAppConfig = saveAppConfig

// New function to handle file modifications from FileSystemObserver
const onFileModified = (path) => {
	// Find the tab associated with the modified file path
	let foundTab = null
	for (const tab of leftTabs.tabs) {
		if (tab.config.handle === path) {
			foundTab = tab
			break
		}
	}
	if (!foundTab) {
		for (const tab of rightTabs.tabs) {
			if (tab.config.handle === path) {
				foundTab = tab
				break
			}
		}
	}

	if (foundTab) {
		if (foundTab.config.ignoreNextNotify) {
			foundTab.config.ignoreNextNotify = false
			return
		}

		foundTab.config.fileModified = true
		foundTab.changed = true // Trigger setter to update tab UI icons

		const fileItem = fileList.find(path)
		if (fileItem && fileItem.length > 0) {
			fileItem[0].changed = true
		}

		// If the modified tab is the active tab, show the notice bar
		if (foundTab === currentTabs.activeTab) {
			ui.showFileModifiedNotice(foundTab, foundTab.config.side)
		} else {
			// If not active tab, still update the global notice bar count
			if (ui.checkGlobalFileModifiedNotice) {
				ui.checkGlobalFileModifiedNotice()
			}
		}
	}
}

const _saveWorkspace = async () => {
	if (workspaceUnloading || restoreInProgress) return

	const orderedFiles = []
	let planTasksSide = null
	let workspaceSettingsSide = null
	let terminalSettingsSide = null
	let editorSettingsSide = null

	const addTabsFrom = (tabBar) => {
		if (tabBar && tabBar.tabs) {
			tabBar.tabs.forEach(tab => {
				if (tab.config && tab.config.handle) {
					if (tab.config.path === "plan_tasks") {
						planTasksSide = tab.config.side
					} else if (tab.config.path === "agent_config") {
						workspace.agentConfigSide = tab.config.side
					} else if (tab.config.path === "workspace_settings") {
						workspaceSettingsSide = tab.config.side
					} else if (tab.config.path === "terminal_settings") {
						terminalSettingsSide = tab.config.side
					} else if (tab.config.path === "editor_settings") {
						editorSettingsSide = tab.config.side
					} else {
						orderedFiles.push({
							name: tab.config.name,
							path: tab.config.path,
							handle: tab.config.handle,
							side: tab.config.side,
						})
					}
				}
			})
		}
	}
	workspace.agentConfigSide = null
	workspace.workspaceSettingsSide = null
	workspace.terminalSettingsSide = null
	workspace.editorSettingsSide = null
	addTabsFrom(leftTabs)
	addTabsFrom(rightTabs)
	workspace.files = orderedFiles
	workspace.planTasksSide = planTasksSide
	workspace.workspaceSettingsSide = workspaceSettingsSide
	workspace.terminalSettingsSide = terminalSettingsSide
	workspace.editorSettingsSide = editorSettingsSide

	workspace.openFolders = fileList.openFolders
	workspace.activeSidebarTab = ui.iconTabBar?.activeTab?.iconId

	// --- Persistence enhancement: Capture active editor tab state ---
	if(!isOpeningWorkspace && !restoreInProgress) {
		const activeLeftTab = leftTabs?.activeTab //leftTabs.tabs.find(tab => tab.config.handle);
		const activeRightTab = rightTabs?.activeTab //rightTabs.tabs.find(tab => tab.config.handle);
	
		if (activeLeftTab) {	
			workspace.activeEditorTabHandle = activeLeftTab.config.handle;
			workspace.activeEditorSide = "left";
		} else if (activeRightTab) {
			workspace.activeEditorTabHandle = activeRightTab.config.handle;
			workspace.activeEditorSide = "right";
		} else {
			workspace.activeEditorTabHandle = null;
			workspace.activeEditorSide = null;
		}
		// -------------------------------------------------------------
	}
	
	workspaceClient.setWorkspace(workspace)
	
	if (workspace.folders) {
		conduitClient.wsSetActiveRoots(workspace.folders).catch(e => console.warn(e));
	}
}

let saveWorkspaceTimeout;
const saveWorkspace = () => {
	clearTimeout(saveWorkspaceTimeout);
	saveWorkspaceTimeout = setTimeout(() => {
		_saveWorkspace().catch(e => console.warn("Error running debounced saveWorkspace:", e));
	}, 250);
}
window.saveWorkspace = saveWorkspace

const updateFileListBackground = () => {
	if (ui.fileListBackground) {
		if (workspace.folders?.length > 0) {
			ui.fileListBackground.style.display = "none"
		} else {
			ui.fileListBackground.style.display = "flex"
		}
	}
}

const updateWorkspaceSelectors = (() => {
	const close = document.querySelector("#workspaceClose")
	const rename = document.querySelector("#workspaceRename")
	const remove = document.querySelector("#workspaceDelete")
	const selectors = document.querySelector("#workspaceSelectors")
	const actions = document.querySelector("#workspaceActions")
	return () => {
		selectors.innerHTML = ""
		for (const name of app.workspaces) {
			// if(name == "default") continue
			let item = document.createElement("ui-menu-item")
			item.setAttribute("command", `app:workspaceOpen:${name}`)
			item.text = name

			selectors.appendChild(item)

			if (workspace.id == name) {
				item.icon = "done"
				if (name !== "default") {
					actions.appendChild(close)
					// actions.appendChild(rename)
					actions.appendChild(remove)

					close.text = `Close workspace`
					rename.text = `Rename workspace "${name}"`
					remove.text = `Delete workspace "${name}"`
				} else {
					close.remove()
					rename.remove()
					remove.remove()
				}
			}
		}
	}
})()

const openWorkspace = (() => {
	const close = document.querySelector("#workspaceClose")
	const rename = document.querySelector("#workspaceRename")
	const remove = document.querySelector("#workspaceDelete")
	const selectors = document.querySelector("#workspaceSelectors")
	const actions = document.querySelector("#workspaceActions")

	// rename for possible future functionality
	rename.remove()
	return async (name, triggered = false) => {
		if (isOpeningWorkspace) return;
		isOpeningWorkspace = true;
		try {
			console.debug(`openWorkspace: Opening workspace ${name}.`)
			let load;
			try {
				load = await workspaceClient.getWorkspace(name)
			} catch(e) {
				console.warn("Failed to load workspace", name, e)
			}

			const hideActions = () => {
				close.remove()
				rename.remove()
				remove.remove()
			}

			if ("undefined" != typeof load) {
				workspaceUnloading = true
				
				// clear the leftTabs
				while (leftTabs.tabs.length > 0) {
					leftTabs.tabs[0].close.click()
				}

				// clear the rightTabs
				while (rightTabs.tabs.length > 0) {
					rightTabs.tabs[0].close.click()
				}

				workspaceUnloading = false

			workspace.name = load.name || "default"
			workspace.folders = load.folders || []
			workspace.files = load.files || []
			try {
				const cadenceResp = await conduitClient.wsRead(".cadence")
				if (!cadenceResp.error && cadenceResp.content) {
					const cadenceConfig = JSON.parse(cadenceResp.content)
					if (cadenceConfig.folders) workspace.folders = cadenceConfig.folders
					if (cadenceConfig.files) workspace.files = cadenceConfig.files
				}
			} catch (e) {
				// Ignore if .cadence doesn't exist
			}
			
			workspace.ignorePaths = load.ignorePaths || [".git", ".modules", "node_modules", "dist", "build"]
			fileList.ignorePaths = workspace.ignorePaths

			if (workspace.folders) {
				conduitClient.wsSetActiveRoots(workspace.folders).catch(e => console.warn(e));
			}
			workspace.openFolders = load.openFolders || []
			workspace.scratchpad = load.scratchpad || ""
			ui.scratchEditor.setValue(workspace.scratchpad || "")
			workspace.sidebarPanelWidths = load.sidebarPanelWidths || {}
			// Backward compatibility
			workspace.systemPromptConfig = load.systemPromptConfig || {} // NEW
			if (load.sidebarWidth && Object.keys(workspace.sidebarPanelWidths).length === 0) {
				workspace.sidebarPanelWidths["folder"] = load.sidebarWidth
			}
			workspace.activeSidebarTab = load.activeSidebarTab || null
			workspace.id = load.id || safeString(workspace.name)
			workspace.activeEditorTabHandle = load.activeEditorTabHandle || null
			workspace.activeEditorSide = load.activeEditorSide || null

			// REMOVED: workspace.promptHistory = load.promptHistory || []; // Removed
			// REMOVED: ui.aiManager.promptHistory = workspace.promptHistory; // Removed
			workspace.aiConfig = load.aiConfig || {}
			// REMOVED: workspace.chatHistory = load.chatHistory || []; // Removed
			// if (ui.aiManager.historyManager) {
			//     ui.aiManager.historyManager.loadHistory(workspace.chatHistory, true);
			// }

			// NEW: Load system prompt settings into the AI Manager
			if (ui.aiManager) {
				const useWorkspaceSettings =
					!!window.workspace?.systemPromptConfig &&
					Object.keys(window.workspace.systemPromptConfig).length > 0
				ui.aiManager.systemPromptConfig = useWorkspaceSettings
					? workspace.systemPromptConfig
					: app.systemPromptConfig
			}

			workspace.agentConfigSide = load.agentConfigSide || null
			workspace.planTasksSide = load.planTasksSide || null
			workspace.workspaceSettingsSide = load.workspaceSettingsSide || null
			workspace.terminalSettingsSide = load.terminalSettingsSide || null
			workspace.editorSettingsSide = load.editorSettingsSide || null

			// NEW: Load AI session metadata and active session ID
			workspace.aiSessionsMetadata = load.aiSessionsMetadata || []
			workspace.activeAiSessionId = load.activeAiSessionId || null
			if (ui.aiManager) {
				// Pass the AI session metadata and active ID to the manager
				ui.aiManager.loadSessions(workspace.aiSessionsMetadata, workspace.activeAiSessionId)
			}

			// After loading workspace, ensure aiManager is initialized with the correct provider's config
			// This assumes ui.aiManager.aiProvider is already set by ui.aiManager.loadSettings() in its init
			const currentProvider = ui.aiManager.aiProvider
			updateFileListBackground()
			if (ui.aiManager.ai) {
				if (workspace.aiConfig[currentProvider]) {
					ui.aiManager.ai.setOptions(workspace.aiConfig[currentProvider], null, null, true, "workspace")
				} else if (app.aiConfig[currentProvider]) {
					ui.aiManager.ai.setOptions(app.aiConfig[currentProvider], null, null, false, "global")
				} else {
					// If no specific config for the current provider, reset to default for that provider
					ui.aiManager.ai.setOptions({}, null, null, false, "global")
				}
			}

			setTimeout(() => {
				ui.scratchEditor.session.setOption("wrap", "free")
				ui.scratchEditor.session.setOption("indentedSoftWrap", false)
				ui.scratchEditor.session.setMode("ace/mode/markdown")
			})

			fileOpen.text = "Add Folder"
			app.workspace = workspace.id

			// Trigger automatic restoration of folders and files
			restoreWorkspaceContent()

			if (name === "default") {
				hideActions()
			}

			saveAppConfig()
			ui.showSidebar()
			fileList.openFolders = workspace.openFolders || []
			updateWorkspaceSelectors()

			if (ui.iconTabBar) {
				if (workspace.activeSidebarTab) {
					ui.iconTabBar.activeTabById = workspace.activeSidebarTab
				}
				const activeTabId = ui.iconTabBar.activeTab?.iconId || "folder"
				const savedWidth = workspace.sidebarPanelWidths?.[activeTabId]

				if (savedWidth) {
					ui.sidebar.style.width = `${savedWidth}px`
					ui.mainContent.style.left = `${savedWidth}px`
				}
			}
		} else {
			if (name === "default") {
				workspace.name = "default"
				workspace.id = "default"
				workspace.files = []
				workspace.folders = []
				workspace.ignorePaths = [".git", ".modules", "node_modules", "dist", "build"]
				// NEW: Initialize empty AI session metadata
				workspace.aiSessionsMetadata = []
				// NEW: Initialize empty system prompt config
				workspace.systemPromptConfig = {}
				workspace.activeAiSessionId = null
				workspace.activeEditorTabHandle = null
				workspace.activeEditorSide = null
				updateFileListBackground()
				// AIManager will handle creating the first session when it gets loadSessions call
				hideActions()
				let item = document.createElement("ui-menu-item")
				item.setAttribute("command", `app:workspaceOpen:default`)
				item.text = name
				selectors.appendChild(item)
				if (name == workspace.name) {
					item.icon = "done"
				}

				saveWorkspace()
			} else {
				window.modal.notice(
					`Couldn't load workspace "${name}". It may have been deleted or corrupted.`,
					"Workspace Error"
				)
				app.workspaces.splice(app.workspaces.indexOf(name), 1)
				saveAppConfig()
				openWorkspace("default")
			}
		}
		} finally {
			isOpeningWorkspace = false;
		}
	}
})()

const prefersDarkMode = window.matchMedia("(prefers-color-scheme: dark)")

const clearInjectedTheme = () => {
	// This function is no longer needed as we're not dynamically injecting editor colors
	// Instead, CSS handles light/dark mode with pre-defined variables.
}

const execCommandSetDarkMode = (mode) => {
	app.darkmode = mode

	switch (mode) {
		case "light":
			document.body.classList.remove("darkmode")
			break
		case "dark":
			document.body.classList.add("darkmode")
			break
		case "system":
			if (prefersDarkMode.matches) {
				// This only updates on initial load and system preference change
				document.body.classList.add("darkmode")
			} else {
				document.body.classList.remove("darkmode")
			}
			break
	}
	saveAppConfig()
	updateThemeAndMode(false) // Update menus, but don't save again
}

prefersDarkMode.addEventListener("change", () => {
	if (app.darkmode === "system") {
		execCommandSetDarkMode("system")
	}
})

const updateThemeAndMode = (doSave = false) => {
	ui.updateThemeAndMode()

	if (currentEditor.getOption("mode") in canPrettify) {
		prettify.removeAttribute("disabled")
	} else {
		prettify.setAttribute("disabled", "disabled")
	}

	if (doSave) saveAppConfig()
}

const execCommandPrettify = () => {
	let text = currentEditor.getValue()
	const mode = currentEditor.getOption("mode")
	if (!(mode in canPrettify)) return

	const parser = canPrettify[mode]
	const activeRow = currentEditor.getCursorPosition().row + 1

	try {
		text = prettier.format(text, {
			parser: parser.name,
			plugins: parser.plugins,
			printWidth: currentEditor.getOption("printMargin") || 120,
			tabWidth: currentEditor.getOption("tabSize") || 4,
			useTabs: !currentEditor.getOption("useSoftTabs") || false,
			semi: false,
		})
		currentEditor.setValue(text)
		currentEditor.clearSelection()
		currentEditor.gotoLine(activeRow)
	} catch (e) {
		console.warn("Unable to prettify", e)
		const m = e.message
		try {
			let match = m.match(/\>\s(\d*) \|/g)
			if (match.length > 0) {
				let l = parseInt(match[0].replace(/[\>\|\s]/g, "")) - 1
				currentEditor.getSession().setAnnotations([
					{
						row: l,
						column: 0,
						text: m, // Or the Json reply from the parser
						type: "error", // also "warning" and "information"
					},
				])
				currentEditor.execCommand("goToNextError")
			}
		} catch (er) {
			console.error("Unable to prettify", e, er)
		}
	}
}

// Extracts a 0-indexed {row, col} from a syntax error message. Handles both
// the backend tree-sitter format ("line N, col M: ...") and the client Prettier
// format ("... (N:M) ..."). Returns null when no position can be parsed.
const parseErrorPosition = (error) => {
	if (typeof error !== "string" || !error) return null
	// Backend tree-sitter: "line N, col M: <label>" (1-indexed)
	let m = error.match(/^line (\d+), col (\d+):/)
	if (m) {
		return { row: Math.max(0, parseInt(m[1], 10) - 1), col: Math.max(0, parseInt(m[2], 10) - 1) }
	}
	// Client Prettier: "Unexpected token (N:M) ..." or "... at N:M" (1-indexed)
	m = error.match(/\((\d+):(\d+)\)/) || error.match(/at (\d+):(\d+)/)
	if (m) {
		return { row: Math.max(0, parseInt(m[1], 10) - 1), col: Math.max(0, parseInt(m[2], 10) - 1) }
	}
	return null
}

const execCommandValidateSyntax = async () => {
	const tab = currentTabs.activeTab
	const path = tab?.config?.path
	const content = currentEditor.getValue()

	// No file path (unsaved/scratch) or no editor: nothing to validate.
	if (!path || !currentEditor) return

	const result = await syntaxValidator.validate(path, content)
	const session = currentEditor.getSession()

	if (!result.valid) {
		const pos = parseErrorPosition(result.error)
		session.setAnnotations([
			{
				row: pos ? pos.row : 0,
				column: pos ? pos.col : 0,
				text: result.error,
				type: "error",
			},
		])
		currentEditor.execCommand("goToNextError")
		return
	}

	// Valid: clear any prior annotations.
	session.setAnnotations([])
	if (result.supported === false) {
		window.modal?.toast?.("Syntax not verified (unsupported language).")
	} else {
		window.modal?.toast?.("Syntax OK.")
	}
}

const execCommandEditorOptions = () => {
	for (const editor of window.editors) {
		// Exclude special editors from global session/renderer options
		if (app.sessionOptions && !["scratch-editor", "ai-prompt-editor"].includes(editor.id)) {
			editor.session.setOptions(app.sessionOptions)
		}
		if (app.rendererOptions && !["scratch-editor", "ai-prompt-editor"].includes(editor.id)) {
			editor.renderer.setOptions(app.rendererOptions)
		}
		if (app.enableLiveAutocompletion) {
			editor.$enableLiveAutocompletion = app.enableLiveAutocompletion
		}
		if (app.keyboardHandler && !["scratch-editor", "ai-prompt-editor"].includes(editor.id)) {
			editor.setKeyboardHandler(app.keyboardHandler)
		}

        // disable workers always because their too old to be very usefull
// 		if (editor.getOption("mode") === "ace/mode/javascript") {
			editor.setOption("useWorker", false)
// 		} else {
// 			editor.setOption("useWorker", true)
// 		}
	}
}

const execCommandAbout = () => {
	const modeStr = terminalManager?.conduitStatus?.mode || "unknown"
	const versionInfo = `Version ${
		window.code.version
	} (${modeStr}) - Copyright &copy; ${new Date().getFullYear()} jakbox.dev`
	const content = `<p>A fast, lightweight code editor designed for local development and AI-driven workflows.</p>

			<p>For issues &amp; bugs please see the <a href="https://github.com/blakjakau/cadence/issues" target="_blank">issue tracker</a></p>
			
			<p>Cadence is open source and uses other open source projects. See <a href="https://github.com/blakjakau/cadence/blob/master/licence.md" target="_blank">here</a> for license information.</p>
			<br/><small>${versionInfo}</small>`
	const title = `<img src="images/code-192-blue.svg" width="32px" style="vertical-align: middle;">&nbsp;Cadence`
	Modal.notice(content, title)
}
const execCommandAddFolder = async () => {
	fileOpen.click()
}
const execCommandToggleFolders = () => {
	ui.toggleSidebar()
}

const execCommandSplitView = () => {
	ui.toggleSplitView()
}

const execCommandToggleSidebarPanel = (panelId) => {
	const isSidebarVisible = document.body.classList.contains("showSidebar")
	const currentPanel = ui.iconTabBar.activeTab?.iconId

	if (isSidebarVisible && currentPanel === panelId) {
		if (panelId === "find_in_page") {
			if (document.activeElement.closest("ui-input") !== ui.searchInput) {
				// Search input is not focused, focus it instead of closing sidebar
				ui.focusSearchInput(0)
				return
			}
		}
		if (panelId == "developer_board") {
			if (!document.activeElement.classList.contains("ace_text-input")) {
				// just focus the tab
				ui.iconTabBar.activeTabById = panelId
				return
			}
		}
		if (panelId == "terminal") {
			if (!document.activeElement.classList.contains("xterm-helper-textarea")) {
				// just focus the tab
				ui.iconTabBar.activeTabById = panelId
				return
			}
		}
		ui.toggleSidebar() // Close the sidebar
	} else if (!isSidebarVisible) {
		ui.iconTabBar.activeTabById = panelId
		ui.toggleSidebar() // Open the sidebar
		if (panelId === "find_in_page") {
			ui.focusSearchInput(300)
		}
	} else {
		ui.iconTabBar.activeTabById = panelId // Switch to the new panel
		if (panelId === "find_in_page") {
			ui.focusSearchInput(100)
		}
	}
}

const execCommandRemoveAllFolders = () => {
	setTimeout(async () => {
		const l = workspace.folders.length
		if (l == 0) {
			window.modal.notice("You don't have any folders in your workspace.", "No Folders")
		} else {
			const confirmed = await window.modal.confirm(
				`Are you sure you want to remove ${l} folder${l > 1 ? "s" : ""} from your workspace?`
			)
			if (confirmed) {
				while (workspace.folders.length > 0) {
					workspace.folders.pop()
				}
				updateFileListBackground()
				ui.showSidebar()
				// saveAppConfig()
				saveWorkspace()
			}
		}
	}, 400)
}

const execCommandRefreshFolders = () => {
	if (window.ui?.fileList?.refreshFolders) {
		window.ui.fileList.refreshFolders();
	}
}

const execCommandRefreshOpenFiles = async () => {
	const tabsToReload = []
	for (const tab of leftTabs.tabs) {
		if (!tab.changed && tab.config.handle && typeof tab.config.handle === "string") {
			tabsToReload.push(tab)
		}
	}
	for (const tab of rightTabs.tabs) {
		if (!tab.changed && tab.config.handle && typeof tab.config.handle === "string") {
			tabsToReload.push(tab)
		}
	}
	for (const tab of tabsToReload) {
		await reloadFile(tab)
	}
}

const execCommandRestoreFolders = () => {
	restoreWorkspaceContent()
}

const execCommandCloseActiveTab = async () => {
	const activeEl = document.activeElement

	// If the active element is within a terminal instance
	if (activeEl && activeEl.closest(".terminal-instance-container")) {
		if (window.terminalManager && window.terminalManager._activeSessionId) {
			const session = window.terminalManager._sessions.get(window.terminalManager._activeSessionId)
			if (session && session.tabItem) {
				window.terminalManager.deleteTerminalSession(session.tabItem.config.id, session.tabItem)
				window.terminalManager.sessionTabBar.activeTab?.click() // Re-clicking the new active tab ensures focus
			}
		}
		return
	}
	// If the active element is within the AI prompt editor
	if (activeEl && activeEl.closest("#ai-prompt-editor-container")) {
		if (ui.aiManager && ui.aiManager.activeSession) {
			ui.aiManager.deleteSession(ui.aiManager.activeSession.id, ui.aiManager.sessionTabBar.activeTab)
		}
		return
	}

	// Fallback to closing the current editor file if neither terminal nor AI is focused
	const tab = ui.currentTabs.activeTab
	if (tab) {
		tab.close.click()
	}
}
const execCommandNextBuffer = () => {
	const activeEl = document.activeElement
	// Check if focus is within the Terminal panel
	if (activeEl && activeEl.closest(".terminal-instance-container")) {
		if (window.terminalManager?.sessionTabBar) {
			window.terminalManager.sessionTabBar.next() // Switches the tab
			window.terminalManager.sessionTabBar.activeTab?.click() // Re-clicking the new active tab ensures focus
		}
		return
	}
	// Check if focus is within the AI panel
	if (activeEl && activeEl.closest("#ai-panel")) {
		if (ui.aiManager?.sessionTabBar) {
			ui.aiManager.sessionTabBar.next()
		}
		return
	}
	// Default to the current editor's tabs
	if (ui.currentTabs) {
		ui.currentTabs.next()
	}
}
const execCommandPrevBuffer = () => {
	const activeEl = document.activeElement
	if (activeEl && activeEl.closest(".terminal-instance-container")) {
		if (window.terminalManager?.sessionTabBar) {
			window.terminalManager.sessionTabBar.prev() // Switches the tab
			window.terminalManager.sessionTabBar.activeTab?.click() // Re-clicking the new active tab ensures focus
		}
	} else if (activeEl && activeEl.closest("#ai-panel")) {
		if (ui.aiManager?.sessionTabBar) {
			ui.aiManager.sessionTabBar.prev()
		}
	} else if (ui.currentTabs) {
		ui.currentTabs.prev()
	}
}
const execCommandJumpToBuffer = (tabIndex) => {
	const index = tabIndex - 1
	const activeEl = document.activeElement
	if (activeEl && activeEl.closest(".terminal-instance-container")) {
		if (window.terminalManager?.sessionTabBar) {
			const tab = window.terminalManager.sessionTabBar.tabs[index]
			if (tab) {
				tab.click()
			}
		}
		return
	}
	if (activeEl && activeEl.closest("#ai-panel")) {
		if (ui.aiManager?.sessionTabBar) {
			const tab = ui.aiManager.sessionTabBar.tabs[index]
			if (tab) {
				tab.click()
			}
		}
		return
	}
	if (ui.currentTabs) {
		const tab = ui.currentTabs.tabs[index]
		if (tab) {
			tab.click()
		}
	}
}

const execCommandSave = async () => {
	const tab = currentTabs.activeTab
	const config = tab.config
	if (config.handle) {
		await saveFile(tab)
		config.session.baseValue = config.session.getValue()
	} else {
		const startIn = await getSuggestedStartDirectory()
		const expandPath = tab.config?.path ? tab.config.path.substring(0, tab.config.path.lastIndexOf('/')) : startIn;
		const newFile = await promptSaveFile(tab.name || "Untitled", startIn, workspace.folders, expandPath)
		if (!newFile) {
			// window.modal.notice("File save operation was cancelled.", "Not Saved")
			return
		}

		config.handle = newFile.path
		config.name = newFile.name
		config.path = newFile.path
		config.folder = newFile.folder
		tab.name = config.name
		tab.setAttribute("title", config.path)

		await saveFile(tab)
		config.session.baseValue = config.session.getValue()

		// This is a new file, add it to the workspace
		syncWorkspaceFile(tab)

		fileList?.addFileToIndex?.(config.path)

		// Refresh the folder in the file list to show the new file
		await fileList.refreshFolder(config.folder)
	}
}

const execCommandSaveAs = async () => {
	const tab = currentTabs.activeTab
	const config = tab.config
	const oldHandle = config.handle
	const oldFolderHandle = config.folder

	const startIn = await getSuggestedStartDirectory()
	const expandPath = tab.config?.path ? tab.config.path.substring(0, tab.config.path.lastIndexOf('/')) : startIn;
	const newFile = await promptSaveFile(config.name || "Untitled", startIn, workspace.folders, expandPath)

	if (!newFile) {
		// window.modal.notice("File save operation was cancelled.", "Not Saved")
		return
	}

	if (oldHandle) {
		workspace.files = workspace.files.filter((f) => f.handle !== oldHandle)
	}

	config.handle = newFile.path
	config.name = newFile.name
	config.path = newFile.path
	config.folder = newFile.folder
	tab.name = config.name
	tab.setAttribute("title", config.path)

	await saveFile(tab)
	syncWorkspaceFile(tab)

	fileList?.addFileToIndex?.(config.path)

	await fileList.refreshFolder(config.folder)
	if (oldFolderHandle && oldFolderHandle !== config.folder) {
		await fileList.refreshFolder(oldFolderHandle)
	}
}

const execCommandOpen = async () => {
	
	return window.ui.omnibox("goto")

	const startIn = await getSuggestedStartDirectory()
	const newHandle = await window.showOpenFilePicker({ startIn }).catch(console.warn)
	if (!newHandle) {
		return
	}
	fileList.open(newHandle[0])
}

const execCommandNewFile = async () => {
	const activeEl = document.activeElement
	let context = "editor" // Default context
	// 1. Check for specific focused elements first
	if (activeEl && activeEl.closest(".terminal-instance-container")) {
		context = "terminal"
	} else if (activeEl && activeEl.closest("#ai-prompt-editor-container")) {
		context = "ai"
	} else if (activeEl && (activeEl.closest(".ace_editor") || activeEl.classList.contains("ace_text-input"))) {
		context = "editor"
	} else if (activeEl == document.body) {
		context = "editor"
	} else {
		// 2. If no editor is focused, use the active sidebar panel as the context
		const activeSidebarTabId = ui.iconTabBar?.activeTab?.iconId
		switch (activeSidebarTabId) {
			case "developer_board":
				context = "ai"
				break
			case "terminal":
				context = "terminal"
				break
			default:
				context = "editor"
				break
		}
	}
	// Execute the 'new' action based on the determined context
	switch (context) {
		case "ai":
			return ui.aiManager.createNewSession()
		case "terminal":
			return window.terminalManager.createNewTerminalSession()
		case "editor":
		default:
			const targetTabs = ui.currentTabs
			let mode = "ace/mode/text"
			let folder = undefined

			const isEditorTab = (t) => {
				if (!t || !t.config) return false
				const path = t.config.path || ""
				if (path === "agent_config" || path === "plan_tasks" || path.startsWith("diff_")) return false
				if (t.config.mode?.mode === "agent_config" || t.config.mode?.mode === "plan_tasks") return false
				if (!t.config.session) return false
				return true
			}

			const srcTab = targetTabs?.activeTab
			if (srcTab && isEditorTab(srcTab)) {
				mode = srcTab.config.mode?.mode || "ace/mode/text"
				folder = srcTab.config.folder || undefined
			} else {
				let found = false
				if (targetTabs && targetTabs.tabs) {
					for (let i = targetTabs.tabs.length - 1; i >= 0; i--) {
						const t = targetTabs.tabs[i]
						if (isEditorTab(t)) {
							mode = t.config.mode?.mode || "ace/mode/text"
							folder = t.config.folder || undefined
							found = true
							break
						}
					}
				}
				if (!found) {
					mode = "ace/mode/text"
				}
			}

			const newSession = ace.createEditSession("", mode)
			if (app.sessionOptions) newSession.setOptions(app.sessionOptions)
			newSession.baseValue = ""
			const tab = targetTabs.add({
				name: "untitled",
				mode: { mode: mode },
				session: newSession,
				folder: folder,
				side: targetTabs === leftTabs ? "left" : "right",
			})
			return tab.click()
	}

	// const srcTab = ui.currentTabs.activeTab
	// const mode = srcTab?.config?.mode?.mode || "";
	// const folder = srcTab?.config?.folder || undefined;
	// const newSession = ace.createEditSession("", mode);

	// // Check for active element focus to determine context
	// const activeEl = document.activeElement;

	// if(activeEl.tagName !== "TEXTAREA") {
	// 	// we're NOT on a text area at all, we'll use the actice sidebar instead
	// 	//GEMINI do this bit? trigger based on the curret active icon in the side iconbar
	// }

	// // If the active element is within a terminal instance
	// if (activeEl && activeEl.closest('.terminal-instance-container')) {
	// 	window.terminalManager.createNewTerminalSession();
	// 	return;
	// }
	// // If the active element is within the AI prompt editor
	// if (activeEl && activeEl.closest('#ai-prompt-editor-container')) {
	// 	ui.aiManager.createNewSession();
	// 	return;
	// }

	// // Apply stored session options to the new session
	// if (app.sessionOptions) {
	// 	newSession.setOptions(app.sessionOptions);
	// }
	// newSession.baseValue = "";

	// let targetTabs = ui.currentTabs

	// const tab = targetTabs.add({ name: "untitled", mode: { mode: mode }, session: newSession, folder: folder, side: (targetTabs === leftTabs) ? "left" : "right" });

	const tab = targetTabs.add({
		name: "untitled",
		mode: { mode: mode },
		session: newSession,
		folder: folder,
		side: targetTabs === leftTabs ? "left" : "right",
	})
	// Set a default icon for new untitled tabs
	tab.defaultStatusIcon = "description"

	// tab.click();
}

const execCommandNewWindow = async () => {
	window.open("/", "new-window", `width=${window.outerWidth},height=${window.outerHeight}`)
}

// Function to reload a file from disk
const reloadFile = async (tab) => {
	const handle = tab.config.path || tab.config.handle
	if (!handle || typeof handle !== "string") {
		console.warn("No valid file handle found for tab:", tab.config.name)
		return
	}

	try {
		const response = await conduitClient.wsRead(handle)
		let text = response.content
		if (text === undefined && response.data) {
			try {
				// Decode UTF-8 base64
				text = decodeURIComponent(escape(atob(response.data)))
			} catch (e) {
				text = atob(response.data)
			}
		}

		// Update the session with the new content
		tab.config.session.baseValue = text // Set baseValue FIRST to avoid dirty state in change event
		tab.config.session.setValue(text)
		tab.config.fileModified = false // Clear the file modified flag
		tab.changed = false // Clear unsaved changes flag
		tab.config.fullPath = response.fullPath
		tab.config.modTime = response.modTime
		tab.config.size = response.size

		if (window.ui && window.ui.fileList) {
			const fileItem = window.ui.fileList.find(handle)
			if (fileItem && fileItem.length > 0) {
				fileItem[0].changed = false
			}
		}

		if (window.ui && window.ui.hideFileModifiedNotice) {
			window.ui.hideFileModifiedNotice(tab.config.side)
		}

		// Target the side-specific editor to avoid focus/session mixups in split pane mode
		const targetEditor = tab.config.side === "right" ? rightEdit : leftEdit;
		const targetTabs = tab.config.side === "right" ? window.ui?.rightTabs : window.ui?.leftTabs;
		if (targetTabs && targetTabs.activeTab === tab) {
			targetEditor.setSession(tab.config.session);
			targetEditor.focus();
		}

		// If a preview (markdown / HTML / image) is currently shown for this tab,
		// re-render it from the freshly-reloaded content. No-op for background
		// tabs or tabs not in preview mode.
		await rerenderTabPreview(tab)
	} catch (error) {
		console.error("Error reloading file:", tab.config.name, error)
		window.modal.notice(
			`Error reloading file ${tab.config.name}:<br><small>${error.message}</small>`,
			"Reload Error"
		)
	}
}

// Expose it globally for ui-main.mjs to call
window.ui.reloadFile = reloadFile

// 	const buildPath = (f) => {
// 	if (!(f instanceof FileSystemFileHandle || f instanceof FileSystemDirectoryHandle)) {
// 		return ""
// 	}
// 	let n = f.name
// 	if (f.container) n = buildPath(f.container) + "/" + n
// 	return n
// }

const syncWorkspaceFile = (tab) => {
	const config = tab.config
	const handle = config.handle
	if (!handle || handle === "plan_tasks") return

	let matched = false
	for (const file of workspace.files) {
		if (file.handle === handle) {
			file.side = config.side
			matched = true
			break
		}
	}

	if (!matched) {
		workspace.files.push({
			name: config.name,
			path: config.path,
			handle: handle,
			side: config.side,
		})
	}
	saveWorkspace()
}
const setupSessionChangeListener = (session, tab) => {
	session.on("change", () => {
		const isDirty = session.getValue() !== session.baseValue

		// Update tab's changed status
		tab.changed = isDirty

		// Update corresponding file list item's changed status
		const handle = tab.config.handle
		if (handle) {
			const fileItem = fileList.byTitle(buildPath(handle))
			if (fileItem) {
				fileItem.changed = isDirty
			}
		}

		// Update notice bar dynamically for in-place diff toggling
		const side = tab.config.side;
		const holder = side === "left" ? ui.leftHolder : ui.rightHolder;
		if (holder && holder.updateNoticeBar) {
			holder.updateNoticeBar(tab);
		}
	})
}

let currentEditor = leftEdit
let currentTabs = leftEdit
let currentMediaView = ui.leftMedia

const setCurrentEditor = (editor) => {
	ui.currentEditor = currentEditor = editor
	ui.currentTabs = currentTabs = editor === leftEdit ? ui.leftTabs : ui.rightTabs
	ui.currentMediaView = currentMediaView = editor === leftEdit ? ui.leftMedia : ui.rightMedia
	ui.aiManager.editor = editor

	const tab = editor?.tabs?.activeTab
	if (tab) {
		fileList.active = tab.config.handle
		tab.scrollIntoViewIfNeeded()
		tab.parentElement.scrollTop = 0
		if (tab.changed && fileList.activeItem) {
			fileList.activeItem.changed = true
		}

		// Update the side property in workspace.files when the active editor changes
		const fileInWorkspace = workspace.files.find((file) => file.handle === tab.config.handle)
		if (fileInWorkspace) {
			fileInWorkspace.side = editor === leftEdit ? "left" : "right"
		}
		saveWorkspace()
	}
}

const renderWorkspaceSettingsView = (panelContent) => {
	const schema = [
		{ type: 'textarea', id: 'filelist-ignore-paths', label: 'Ignored Paths (comma-separated)', rows: 5 }
	];
	const values = {
		'filelist-ignore-paths': (fileList.ignorePaths || []).join(', ')
	};
	panelContent.render(schema, values, "Workspace Settings", "folder", "var(--theme)");
	
	panelContent.off('settings-saved');
	panelContent.on('settings-saved', (e) => {
		const newPaths = e.detail['filelist-ignore-paths'].split(',').map(p => p.trim()).filter(p => p);
		fileList.ignorePaths = newPaths;
		fileList.dispatch('settings-changed', { ignorePaths: newPaths });
		saveWorkspace();
		window.modal.toast("Workspace settings saved.");
	});
}

const renderTerminalSettingsView = async (panelContent) => {
	const tm = window.terminalManager;
	if (!tm) return;
	await tm._checkConduitStatus();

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
	];

	if (tm.conduitStatus.isInstalled) {
		schema.push({
			type: "button",
			id: "uninstall-btn",
			label: "Uninstall",
			text: "Uninstall Conduit",
			className: "themed cancel",
			onClickEvent: "uninstall-conduit",
			help: "Remove the app and disable the protocol handler."
		});
	} else if (tm.conduitStatus.isRunning) {
		schema.push({ type: "button", id: "install-btn", label: "Install Conduit", className: "themed", onClickEvent: "install-conduit" });
	}

	const values = {
		"terminal-prompt": tm.config.prompt,
		"terminal-bg-color": tm.config.backgroundColor,
		"terminal-font-size": tm.config.fontSize,
		"terminal-default-dir": tm.config.defaultDir
	};

	panelContent.render(schema, values, "Terminal Settings", "terminal", "#2da44e");

	panelContent.off("settings-saved");
	panelContent.off("install-conduit");
	panelContent.off("uninstall-conduit");

	panelContent.on("settings-saved", (e) => {
		tm.config.prompt = e.detail["terminal-prompt"];
		tm.config.backgroundColor = e.detail["terminal-bg-color"];
		tm.config.fontSize = parseInt(e.detail["terminal-font-size"]);
		tm.config.defaultDir = e.detail["terminal-default-dir"];
		tm._saveSettings();
		window.modal.toast("Terminal settings saved.");
	});

	panelContent.on("install-conduit", (e) => tm._installConduit(e.detail.element));
	panelContent.on("uninstall-conduit", async (e) => {
		const confirmed = await window.modal.confirm(
			"Are you sure you want to uninstall the Conduit helper? This will close all active terminal sessions and stop the helper process.",
			"Confirm Uninstall"
		);
		if (confirmed) {
			tm._uninstallConduit(e.detail.element);
		}
	});
}

const renderEditorSettingsView = (panelContent) => {
	const schema = [
		{
			type: "select",
			id: "editor-keyboard-handler",
			label: "Keyboard Handler",
			options: [
				{ value: "default", text: "Default" },
				{ value: "ace/keyboard/vim", text: "Vim" },
				{ value: "ace/keyboard/emacs", text: "Emacs" },
				{ value: "ace/keyboard/sublime", text: "Sublime" }
			]
		},
		{ type: "number", id: "editor-font-size", label: "Font Size" },
		{ type: "text", id: "editor-font-family", label: "Font Family" },
		{ type: "number", id: "editor-tab-size", label: "Tab Size" },
		{ type: "checkbox", id: "editor-use-soft-tabs", label: "Use Soft Tabs", text: "Insert spaces instead of tabs" },
		{ type: "checkbox", id: "editor-live-autocompletion", label: "Live Autocompletion", text: "Enable autocompletion as you type" },
		{ type: "checkbox", id: "editor-basic-autocompletion", label: "Basic Autocompletion", text: "Enable Ctrl+Space autocompletion" },
		{
			type: "select",
			id: "editor-wrap",
			label: "Wrap Mode",
			options: [
				{ value: "off", text: "Off" },
				{ value: "free", text: "Soft Wrap" },
				{ value: "80", text: "80 Columns" },
				{ value: "40", text: "40 Columns" }
			]
		},
		{ type: "checkbox", id: "editor-show-gutter", label: "Show Gutter", text: "Show line numbers gutter" },
		{ type: "checkbox", id: "editor-highlight-line", label: "Highlight Active Line", text: "Highlight the currently active line" },
		{ type: "checkbox", id: "editor-show-invisibles", label: "Show Invisibles", text: "Show hidden whitespace characters" },
		{ type: "checkbox", id: "editor-indent-guides", label: "Show Indent Guides", text: "Display vertical lines indicating indent level" },
		{ type: "checkbox", id: "editor-print-margin", label: "Show Print Margin", text: "Show a vertical line at print margin" }
	];

	const getOpt = (name, type) => {
		if (type === "session" && app.sessionOptions && app.sessionOptions[name] !== undefined) {
			return app.sessionOptions[name];
		}
		if (type === "renderer" && app.rendererOptions && app.rendererOptions[name] !== undefined) {
			return app.rendererOptions[name];
		}
		return ui.leftEdit.getOption(name);
	};

	const values = {
		"editor-keyboard-handler": app.keyboardHandler || "ace/keyboard/sublime",
		"editor-font-size": getOpt("fontSize", "renderer") || 12,
		"editor-font-family": getOpt("fontFamily", "renderer") || "roboto mono",
		"editor-tab-size": getOpt("tabSize", "session") || 4,
		"editor-use-soft-tabs": getOpt("useSoftTabs", "session") !== false,
		"editor-live-autocompletion": app.enableLiveAutocompletion !== false,
		"editor-basic-autocompletion": getOpt("enableBasicAutocompletion", "session") !== false,
		"editor-wrap": getOpt("wrap", "session") || "off",
		"editor-show-gutter": getOpt("showGutter", "renderer") !== false,
		"editor-highlight-line": getOpt("highlightActiveLine", "renderer") !== false,
		"editor-show-invisibles": getOpt("showInvisibles", "renderer") === true,
		"editor-indent-guides": getOpt("displayIndentGuides", "renderer") !== false,
		"editor-print-margin": getOpt("showPrintMargin", "renderer") === true
	};

	panelContent.render(schema, values, "Editor Settings", "settings", "#0969da", true);

	panelContent.off("settings-saved");
	panelContent.on("settings-saved", async (e) => {
		if (!app.sessionOptions) app.sessionOptions = {};
		if (!app.rendererOptions) app.rendererOptions = {};

		app.keyboardHandler = e.detail["editor-keyboard-handler"];
		app.rendererOptions.fontSize = parseInt(e.detail["editor-font-size"]) || 12;
		app.rendererOptions.fontFamily = e.detail["editor-font-family"] || "roboto mono";
		app.sessionOptions.tabSize = parseInt(e.detail["editor-tab-size"]) || 4;
		app.sessionOptions.useSoftTabs = !!e.detail["editor-use-soft-tabs"];
		app.enableLiveAutocompletion = !!e.detail["editor-live-autocompletion"];
		app.sessionOptions.enableBasicAutocompletion = !!e.detail["editor-basic-autocompletion"];
		app.sessionOptions.wrap = e.detail["editor-wrap"];
		app.rendererOptions.showGutter = !!e.detail["editor-show-gutter"];
		app.rendererOptions.highlightActiveLine = !!e.detail["editor-highlight-line"];
		app.rendererOptions.showInvisibles = !!e.detail["editor-show-invisibles"];
		app.rendererOptions.displayIndentGuides = !!e.detail["editor-indent-guides"];
		app.rendererOptions.showPrintMargin = !!e.detail["editor-print-margin"];

		execCommandEditorOptions();
		await saveAppConfig();
	});

	// --- Remote Access accordion (separate from Editor Settings) ---
	const remoteSchema = [
		{ type: "checkbox", id: "remote-enable-client", label: "Enable Remote Client", text: "Allow remote clients to connect" },
		{ type: "textarea", id: "remote-allowed-origins", label: "Allowed Origins (one per line)", rows: 5, text: "Origin patterns allowed to connect. Supports wildcards: *.example.com, http://localhost:3022" },
		{ type: "checkbox", id: "remote-enable-session-settings", label: "Enable Session Settings", text: "Show session settings panel to remote clients" },
		{ type: "checkbox", id: "remote-allow-prompts", label: "Allow Remote Prompts", text: "Allow remote clients to send prompts" }
	];
	const remoteValues = {
		"remote-enable-client": app.enableRemoteClient !== false,
		"remote-allowed-origins": (app.allowedOrigins || []).join('\n'),
		"remote-enable-session-settings": app.enableSessionSettings !== false,
		"remote-allow-prompts": app.allowRemotePrompts !== false
	};

	// Build the second accordion manually since SettingsPanel.render() only supports one
	const container = panelContent.querySelector(".artifacts-accordion-container");
	const remoteAccordion = document.createElement("div");
	remoteAccordion.className = "accordion-item expanded";

	const rHeader = document.createElement("div");
	rHeader.className = "accordion-header";
	const rHeaderLeft = document.createElement("div");
	rHeaderLeft.className = "header-left";
	const rIcon = document.createElement("ui-icon");
	rIcon.textContent = "wifi";
	rIcon.style.color = "#2ea043";
	const rTitle = document.createElement("span");
	rTitle.textContent = "Remote Access";
	rHeaderLeft.append(rIcon, rTitle);
	rHeader.append(rHeaderLeft);
	const rArrow = document.createElement("ui-icon");
	rArrow.className = "expand-arrow";
	rArrow.textContent = "expand_less";
	rHeader.append(rArrow);

	const rContent = document.createElement("div");
	rContent.className = "accordion-content";
	rContent.style.padding = "20px";

	const rForm = document.createElement("form");
	rForm.className = "settings-grid";
	rForm.addEventListener("submit", (e) => e.preventDefault());

	for (const item of remoteSchema) {
		const itemContainer = new Block();
		itemContainer.classList.add("setting-item", `setting-type-${item.type}`);
		let label, input;
		if (item.label && item.type !== "heading") {
			label = document.createElement("label");
			label.textContent = item.label;
			label.setAttribute("for", item.id);
		}
		switch (item.type) {
			case "textarea":
				input = document.createElement("textarea");
				input.id = item.id;
				input.name = item.id;
				input.value = remoteValues[item.id] || "";
				if (item.rows) input.rows = item.rows;
				if (label) itemContainer.append(label);
				itemContainer.append(input);
				break;
			case "checkbox":
			case "boolean":
				if (label) itemContainer.append(label);
				const cbWrapper = new Block();
				const cbLabel = document.createElement("label");
				input = document.createElement("input");
				input.type = "checkbox";
				input.id = item.id;
				input.name = item.id;
				input.checked = !!remoteValues[item.id];
				cbLabel.append(input, ` ${item.text || ""}`);
				cbWrapper.append(cbLabel);
				itemContainer.append(cbWrapper);
				break;
		}
		rForm.append(itemContainer);
	}

	// Save dynamically on change (checkbox toggle / textarea blur).
	rForm.addEventListener("change", () => {
		const vals = {};
		for (const item of remoteSchema) {
			const el = rForm.querySelector(`[name="${item.id}"]`);
			if (!el) continue;
			if (item.type === "checkbox" || item.type === "boolean") vals[item.id] = el.checked;
			else vals[item.id] = el.value;
		}
		panelContent.dispatch("remote-settings-saved", vals);
	});

	rContent.append(rForm);
	remoteAccordion.append(rHeader, rContent);
	container.append(remoteAccordion);

	rHeader.onclick = () => {
		const isExpanded = remoteAccordion.classList.toggle("expanded");
		if (isExpanded) {
			rContent.style.display = "";
			rArrow.style.transform = "rotate(0deg)";
			rArrow.textContent = "expand_less";
		} else {
			rContent.style.display = "none";
			rArrow.style.transform = "rotate(180deg)";
			rArrow.textContent = "expand_more";
		}
	};

	panelContent.off("remote-settings-saved");
	panelContent.on("remote-settings-saved", async (e) => {
		app.enableRemoteClient = !!e.detail["remote-enable-client"];
		app.allowedOrigins = (e.detail["remote-allowed-origins"] || "").split('\n').map(s => s.trim()).filter(s => s);
		app.enableSessionSettings = !!e.detail["remote-enable-session-settings"];
		app.allowRemotePrompts = !!e.detail["remote-allow-prompts"];

		await saveAppConfig();
		window.modal.toast("Remote access settings saved.");

		// Notify remote-service to relay the updated config to remote clients
		document.dispatchEvent(new CustomEvent("app-config-changed", {
			detail: {
				allowedOrigins: app.allowedOrigins || [],
				enableRemoteClient: app.enableRemoteClient,
				enableSessionSettings: app.enableSessionSettings,
				allowRemotePrompts: app.allowRemotePrompts
			}
		}));
	});
}

const openWorkspaceSettings = (targetEditor = leftEdit) => {
	{
		let tab = leftTabs.tabs.find(t => t.config?.path === "workspace_settings")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
		tab = rightTabs.tabs.find(t => t.config?.path === "workspace_settings")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
	}

	const removeEmptyUntitledTab = (tabGroup) => {
		if (tabGroup.tabs.length === 1) {
			const tab = tabGroup.tabs[0]
			if (tab.config.name === "untitled" && tab.config.session.getValue() === "") {
				tabGroup.remove(tab, true)
			}
		}
	}
	removeEmptyUntitledTab(leftTabs)
	removeEmptyUntitledTab(rightTabs)

	const tab = targetEditor.tabs.add({
		name: "Workspace Settings",
		path: "workspace_settings",
		mode: { mode: "workspace_settings" },
		session: null,
		side: targetEditor === leftEdit ? "left" : "right",
		handle: "workspace_settings",
		folder: "",
		fileModified: false,
		defaultStatusIcon: "folder",
	})
	
	tab.classList.add("workspace-settings-tab")
	if (!restoreInProgress) tab.click()
}

const openTerminalSettings = (targetEditor = leftEdit) => {
	{
		let tab = leftTabs.tabs.find(t => t.config?.path === "terminal_settings")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
		tab = rightTabs.tabs.find(t => t.config?.path === "terminal_settings")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
	}

	const removeEmptyUntitledTab = (tabGroup) => {
		if (tabGroup.tabs.length === 1) {
			const tab = tabGroup.tabs[0]
			if (tab.config.name === "untitled" && tab.config.session.getValue() === "") {
				tabGroup.remove(tab, true)
			}
		}
	}
	removeEmptyUntitledTab(leftTabs)
	removeEmptyUntitledTab(rightTabs)

	const tab = targetEditor.tabs.add({
		name: "Terminal Settings",
		path: "terminal_settings",
		mode: { mode: "terminal_settings" },
		session: null,
		side: targetEditor === leftEdit ? "left" : "right",
		handle: "terminal_settings",
		folder: "",
		fileModified: false,
		defaultStatusIcon: "terminal",
	})
	
	tab.classList.add("terminal-settings-tab")
	if (!restoreInProgress) tab.click()
}

const openEditorSettings = (targetEditor = leftEdit) => {
	{
		let tab = leftTabs.tabs.find(t => t.config?.path === "editor_settings")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
		tab = rightTabs.tabs.find(t => t.config?.path === "editor_settings")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
	}

	const removeEmptyUntitledTab = (tabGroup) => {
		if (tabGroup.tabs.length === 1) {
			const tab = tabGroup.tabs[0]
			if (tab.config.name === "untitled" && tab.config.session.getValue() === "") {
				tabGroup.remove(tab, true)
			}
		}
	}
	removeEmptyUntitledTab(leftTabs)
	removeEmptyUntitledTab(rightTabs)

	const tab = targetEditor.tabs.add({
		name: "Editor Settings",
		path: "editor_settings",
		mode: { mode: "editor_settings" },
		session: null,
		side: targetEditor === leftEdit ? "left" : "right",
		handle: "editor_settings",
		folder: "",
		fileModified: false,
		defaultStatusIcon: "settings",
	})
	
	tab.classList.add("editor-settings-tab")
	if (!restoreInProgress) tab.click()
}

const renderPlanTasksView = (container) => {
	if (container && typeof container.update === "function") {
		container.update();
	}
}

const openPlanAndTaskList = (targetEditor = leftEdit) => {
	{
		let tab = leftTabs.tabs.find(t => t.config?.path === "plan_tasks")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
		tab = rightTabs.tabs.find(t => t.config?.path === "plan_tasks")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
	}

	const removeEmptyUntitledTab = (tabGroup) => {
		if (tabGroup.tabs.length === 1) {
			const tab = tabGroup.tabs[0]
			if (tab.config.name === "untitled" && tab.config.session.getValue() === "") {
				tabGroup.remove(tab, true)
			}
		}
	}
	removeEmptyUntitledTab(leftTabs)
	removeEmptyUntitledTab(rightTabs)

	const tab = targetEditor.tabs.add({
		name: "Session Artifacts & Settings",
		path: "plan_tasks",
		mode: { mode: "plan_tasks" },
		session: null,
		side: targetEditor === leftEdit ? "left" : "right",
		handle: "plan_tasks",
		folder: "",
		fileModified: false,
		defaultStatusIcon: "playlist_add_check",
	})
	
	tab.classList.add("plan-tasks-tab")
	if (!restoreInProgress) tab.click()
}

const openAgentConfig = (targetEditor = leftEdit) => {
	{
		let tab = leftTabs.tabs.find(t => t.config?.path === "agent_config")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
		tab = rightTabs.tabs.find(t => t.config?.path === "agent_config")
		if (tab) {
			if (!restoreInProgress) tab.click()
			return
		}
	}

	const removeEmptyUntitledTab = (tabGroup) => {
		if (tabGroup.tabs.length === 1) {
			const tab = tabGroup.tabs[0]
			if (tab.config.name === "untitled" && tab.config.session.getValue() === "") {
				tabGroup.remove(tab, true)
			}
		}
	}
	removeEmptyUntitledTab(leftTabs)
	removeEmptyUntitledTab(rightTabs)

	const tab = targetEditor.tabs.add({
		name: "Agent Config",
		path: "agent_config",
		mode: { mode: "agent_config" },
		session: null,
		side: targetEditor === leftEdit ? "left" : "right",
		handle: "agent_config",
		folder: "",
		fileModified: false,
		defaultStatusIcon: "developer_board",
	})
	
	tab.classList.add("agent-config-tab")
	if (!restoreInProgress) tab.click()
}

/**
 * Opens (or reuses) the read-only "History preview" file tab in the main editor.
 * It is an unsaved in-memory tab (no path/handle) rendered in markdown mode,
 * so the AI session panel and the preview can both be visible at once.
 * @param {string} markdown - The compacted-history markdown (built by ai-manager).
 * @param {string} [tabId="history_preview"] - Stable id used for reuse.
 */
const openHistoryPreviewTab = (markdown = "", targetEditor = leftEdit) => {
	const tabPath = "history_preview";

	{
		let tab = leftTabs.tabs.find(t => t.config?.path === tabPath)
		if (tab) {
			// Discard the previous in-memory session before swapping it out.
			if (tab.config.session && typeof tab.config.session.destroy === "function") {
				tab.config.session.destroy()
			}
			const newSession = ace.createEditSession(markdown, "ace/mode/markdown")
			newSession.baseValue = markdown
			newSession.setOption("wrap", "free")
			newSession.setOption("indentedSoftWrap", false)
			newSession.setOption("readOnly", true)
			tab.config.session = newSession
			// Read-only content: always present as rendered markdown.
			tab.config.viewMode = "preview"
			if (!restoreInProgress) tab.click()
			return
		}
	}

	// Always target the left editor (the file-tab preview lives in the main pane).
	const tab = leftTabs.add({
		name: "History preview",
		path: tabPath,
		mode: { mode: "ace/mode/markdown" },
		session: null,
		side: "left",
		handle: "",
		folder: "",
		fileModified: false,
		defaultStatusIcon: "text_format",
	})

	// Set the (in-memory) session BEFORE clicking so the markdown preview panel
	// has live content to render (it reads session.getValue()).
	const previewSession = ace.createEditSession(markdown, "ace/mode/markdown")
	previewSession.baseValue = markdown
	previewSession.setOption("wrap", "free")
	previewSession.setOption("indentedSoftWrap", false)
	previewSession.setOption("readOnly", true)
	tab.config.session = previewSession
	targetEditor.setSession(previewSession)
	execCommandEditorOptions()

	// The content is not editable, so present it rendered (markdown view)
	// rather than as raw text.
	tab.config.viewMode = "preview"

	// Cosmetic class so CSS can style the preview tab distinctively. It is a
	// disposable, read-only, unsaved in-memory view; its standard close handler
	// (closeTab) is safe to use since it has no real file to observe.
	tab.classList.add("preview-tab")

	if (!restoreInProgress) tab.click()
}

const openDiffTab = (filePath, backupId, targetEditor = leftEdit) => {
	const clean = (p) => p ? p.replace(/\\/g, '/') : '';
	const normPath = clean(filePath);
	const filename = normPath.split("/").pop();
	const diffTabPath = `diff_${backupId}`;

	// Don't add a new tab if it's already open
	{
		const findOpenTab = (tabBar) => {
			for (const tab of tabBar.tabs) {
				if (tab.config?.path === diffTabPath) {
					return tab;
				}
			}
			return null;
		};

		let tab = findOpenTab(leftTabs)
		if (tab) return tab.click()
		tab = findOpenTab(rightTabs)
		if (tab) return tab.click()
	}

	const tab = targetEditor.tabs.add({
		name: `Diff: ${filename}`,
		path: diffTabPath,
		mode: { 
			mode: "diff",
			backupId: backupId,
			filePath: filePath
		},
		session: null,
		side: targetEditor === leftEdit ? "left" : "right",
		handle: diffTabPath,
		folder: "",
		fileModified: false,
		defaultStatusIcon: "difference",
	})
	
	tab.classList.add("diff-tab")
	tab.click()
}

/**
 * Opens an in-memory image (a base64 data URL) in a media view panel,
 * reusing a single "Image" tab so successive clicks swap the content.
 * Used to inspect AI chat image attachments that live only in memory.
 *
 * @param {string} dataUrl - Full `data:mime;base64,...` URL of the image.
 * @param {string} [name="image"] - Display name shown on the tab.
 */
const openImageTab = (dataUrl, name = "image") => {
	const tabPath = "image_view";

	{
		let tab = leftTabs.tabs.find(t => t.config?.path === tabPath)
		if (tab) {
			// Swap the in-memory image and bring the tab forward.
			tab.config.dataUrl = dataUrl
			tab.config.name = name
			tab.label = name
			tab.click()
			return
		}
	}

	const tab = leftTabs.add({
		name: name,
		path: tabPath,
		mode: { mode: "media" },
		session: null,
		side: "left",
		handle: "",
		folder: "",
		fileModified: false,
		defaultStatusIcon: "image",
		dataUrl: dataUrl,
	})
	tab.classList.add("preview-tab")
	if (!restoreInProgress) tab.click()
}

ui.renderPlanTasksView = renderPlanTasksView
ui.openPlanAndTaskList = openPlanAndTaskList
ui.openAgentConfig = openAgentConfig
ui.openWorkspaceSettings = openWorkspaceSettings
ui.openTerminalSettings = openTerminalSettings
ui.openEditorSettings = openEditorSettings
ui.openDiffTab = openDiffTab
ui.openHistoryPreviewTab = openHistoryPreviewTab
ui.openImageTab = openImageTab

const openFileHandle = async (handle, knownPath = null, targetEditor = currentEditor, opts = {}) => {
	let path = typeof handle === "string" ? handle : handle.path || knownPath
	let name = typeof handle === "string" ? path.split("/").pop() : handle.name

	// When a file is opened from a preview panel (opts.preview), the resulting
	// tab should be shown in its preview view (HTML/Markdown) rather than the
	// raw code editor, matching how the source panel is itself being viewed.
	const _isPreviewableName = (n) => {
		const l = (n || "").toLowerCase()
		return l.endsWith(".html") || l.endsWith(".htm") || l.endsWith(".md") || l.endsWith(".markdown")
	}

	// don't add a new tab if the file is already open in a tab
	{
		const clean = (p) => p ? p.replace(/\\/g, '/') : '';
		const normPath = clean(path);
		const findOpenTab = (tabBar) => {
			for (const tab of tabBar.tabs) {
				const normTabPath = clean(tab.config?.path);
				if (normTabPath === normPath || normTabPath.endsWith('/' + normPath) || normPath.endsWith('/' + normTabPath)) {
					return tab;
				}
			}
			return null;
		};

		let tab = findOpenTab(leftTabs)
		if (!tab) tab = findOpenTab(rightTabs)
		if (tab) {
			// Opening from a preview panel: if the already-open tab is a
			// previewable type, switch it to the preview view so it matches how
			// the source panel is being shown.
			if (opts.preview && _isPreviewableName(tab.config?.name)) {
				tab.config.viewMode = "preview"
			}
			return tab.click()
		}
	}

	let fileMode = { mode: "" }
	const images = "png|jpg|jpeg|bmp|tiff|gif|webp|ico".split("|")
	let isImage = false
	for (const i of images) {
		if (name.toLowerCase().endsWith(i)) {
			isImage = true
			fileMode.mode = "media"
			break
		}
	}

	let text = ""
	let rawData = null
	let fileData = null
	try {
		fileData = await conduitClient.wsRead(path)
		if (fileData.error) throw new Error(fileData.error)
		rawData = fileData.data
		if (!isImage) {
			text = decodeURIComponent(escape(atob(fileData.data)))
		}
	} catch (e) {
		window.modal.notice(`Failed to open file ${path}:<br><small>${e.message}</small>`, "Read Error")
		return
	}

	// lookup editor modes
	for (let n in ace_modes) {
		const mode = ace_modes[n]

		// HTML should be html, not django
		if (mode.name == "django") continue

		if (name.match(mode.extRe)) {
			fileMode = mode
			break
		}
	}

	if (fileMode.mode == "") {
		// attempt to infer from line 1
		const filters = {
			"ace/mode/sh": /#!.*bash/,
			"ace/mode/javascript": /#!.*node/,
		}
		for (let n in filters) {
			let filter = filters[n]
			if (fileMode.mode == "") {
				const match = filter.exec(text)
				if (match && match.index === 0) {
					fileMode.mode = n
				}
			}
		}
	}

	if (fileMode.mode == "") {
		if (name.startsWith(".")) {
			fileMode.mode = "ace/mode/sh"
		} else {
			fileMode.mode = "ace/mode/text"
		}
	}

	if (fileMode.mode == "") {
		console.warn("Unsupported File", name)
		window.modal.notice(
			`Unsupported or unrecognised file type: <strong>${name.split(".").pop().toUpperCase()}</strong>`,
			"Unsupported File"
		)
		return
	}

	if (fileMode.name == "javascript" && 1 == 0) {
		text = prettier.format(text, {
			parser: "babel",
			plugins: [parserBabel, parserHtml],
			printWidth: 120,
			tabWidth: 4,
			useTabs: true,
			semi: false,
		})
	}

	// Check for and remove empty "untitled" tabs before opening a new file.
	const removeEmptyUntitledTab = (tabGroup) => {
		if (tabGroup.tabs.length === 1) {
			const tab = tabGroup.tabs[0]
			if (tab.config.name === "untitled" && tab.config.session.getValue() === "") {
				tabGroup.remove(tab, true) // Pass true to suppress defaultTab creation
			}
		}
	}

	removeEmptyUntitledTab(leftTabs)
	removeEmptyUntitledTab(rightTabs)

	const tabIcon = getIconForFileName(name)
	const newSession = ace.createEditSession(text, fileMode.mode)
	newSession.baseValue = text

	targetEditor.setSession(newSession)
	execCommandEditorOptions()

	// Markdown files open in the rendered preview view by default; the panel's
	// "Edit" button (or Alt+P) switches back to the raw text editor.
	// When opened from a preview panel (opts.preview), HTML files also open in
	// their preview view so the new tab matches how the source is shown.
	const lowerName = name.toLowerCase()
	const isMarkdown = lowerName.endsWith(".md") || lowerName.endsWith(".markdown")
	const isHtml = lowerName.endsWith(".html") || lowerName.endsWith(".htm")
	const usePreview = isMarkdown || (opts.preview && isHtml)

	let projectFolder = typeof handle === "string" ? "" : handle.container;
	if (!projectFolder && typeof path === "string") {
		// Find the longest matching workspace folder
		const matches = workspace.folders.filter(f => path.startsWith(f));
		if (matches.length > 0) {
			projectFolder = matches.sort((a, b) => b.length - a.length)[0];
		} else {
			// Fallback to the immediate parent directory
			projectFolder = path.substring(0, path.lastIndexOf('/')) || '.';
		}
	}

	const tab = targetEditor.tabs.add({
		name: name,
		path: path,
		mode: fileMode,
		session: newSession,
		side: targetEditor === leftEdit ? "left" : "right",
		handle: path,
		folder: projectFolder,
		fileModified: false,
		defaultStatusIcon: tabIcon, // Pass the determined icon to the new tab.
		rawData: rawData,
		fullPath: fileData ? fileData.fullPath : undefined,
		modTime: fileData ? fileData.modTime : undefined,
		size: fileData ? fileData.size : undefined,
		// .md files default to the rendered markdown preview (see updateEditorUI).
		// HTML files opened from a preview panel also default to preview mode.
		viewMode: usePreview ? "preview" : undefined,
	})
	setupSessionChangeListener(newSession, tab)
	if(!restoreInProgress) tab.click()
	observeFile(path, onFileModified) // Observe the file for changes

	// Only add to workspace and save if it's a newly opened file, not from a restore
	if (knownPath === null) {
		syncWorkspaceFile(tab)
	}
}

// Expose the opener so panels (e.g. the markdown preview) can open files in
// tabs. Reuses an existing tab when one matches the path, else opens a new one.
ui.openFileHandle = openFileHandle

const fileMenu = document.getElementById("file_context")
const folderMenu = document.getElementById("folder_context")
const topfolderMenu = document.getElementById("top_folder_context")

// The item the context menu is currently shown for. Stored at module scope
// (not on `fileList._contextElement`) because FileList._render resets that to
// null on every re-render, which would wipe a tab's context before the user
// clicks a menu item. Set in handleFileContextMenu for both the editor-tab and
// filelist paths; read by the shared click handler below.
let _contextItem = null
// True when the context menu was opened from an editor file/folder tab (as
// opposed to the filelist). Only then do we offer "Open Files Here", since
// the filelist already shows the file in place.
let _contextFromTab = false

const _revealItem = document.getElementById("file_context_reveal")
const _revealSplit = document.getElementById("file_context_reveal_split")
const _setRevealVisible = (visible) => {
	if (_revealItem) _revealItem.style.display = visible ? "" : "none"
	if (_revealSplit) _revealSplit.style.display = visible ? "" : "none"
}

const _previewItem = document.getElementById("file_context_preview")
const _previewSplit = document.getElementById("file_context_preview_split")
const _setPreviewVisible = (visible) => {
	if (_previewItem) _previewItem.style.display = visible ? "" : "none"
	if (_previewSplit) _previewSplit.style.display = visible ? "" : "none"
}
const _htmlPreviewItem = document.getElementById("file_context_html_preview")
const _htmlPreviewSplit = document.getElementById("file_context_html_preview_split")
const _setHtmlPreviewVisible = (visible) => {
	if (_htmlPreviewItem) _htmlPreviewItem.style.display = visible ? "" : "none"
	if (_htmlPreviewSplit) _htmlPreviewSplit.style.display = visible ? "" : "none"
}
// True when the path is a markdown file (.md / .markdown, any case).
const _isMarkdownPath = (p) => {
	const n = (p || "").toLowerCase()
	return n.endsWith(".md") || n.endsWith(".markdown")
}
// True when the path is an HTML file (.html / .htm, any case).
const _isHtmlPath = (p) => {
	const n = (p || "").toLowerCase()
	return n.endsWith(".html") || n.endsWith(".htm")
}

// Reveal a file/folder in the sidebar file list: show the sidebar, switch to
// the files panel, expand all ancestor folders, then scroll to and flash the
// target item. Used by the "Open Files Here" context-menu command (opened from
// an editor tab) so the user can see where a file lives in the tree.
const revealInFileList = async (path) => {
	if (!path) return
	const fl = ui.fileList
	if (!fl) return

	// 1. Make the sidebar visible (it is hidden by default via the body class).
	if (!document.body.classList.contains("showSidebar")) {
		document.body.classList.add("showSidebar")
		const sb = ui.sidebar
		const mc = ui.mainContent
		if (sb && mc) {
			const w = sb.offsetWidth || 350
			sb.style.width = w + "px"
			mc.style.left = w + "px"
		}
	}

	// 2. Switch the sidebar to the files panel.
	if (ui.iconTabBar) ui.iconTabBar.activeTabById = "folder"

	// 3. Compute the ancestor folder paths (everything except the leaf).
	// Trim leading slashes: the item `title` attributes are built from the
	// workspace root with no leading "/" (see `readAndOrderDirectory`), so a
	// path like "/src/foo.mjs" must be searched as "src/foo.mjs".
	const norm = String(path).replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "")
	const parts = norm.split("/").filter(Boolean)
	const ancestors = []
	for (let i = 1; i < parts.length; i++) {
		ancestors.push(parts.slice(0, i).join("/"))
	}

	// 4. Pre-load any missing ancestor trees into the data model so the full
	//    path is present when we re-render. The `openFolders` setter below
	//    triggers a re-render that expands every folder in the set and loads
	//    its children (cascading), so the target item ends up in the DOM.
	const findNode = (list, p) => (list || []).find((n) => n.path === p)
	let level = fl._tree || []
	for (const a of ancestors) {
		const node = findNode(level, a)
		if (!node) break // ancestor not in the tree; stop
		if (!node.tree) node.tree = await readAndOrderDirectory(node)
		level = node.tree || []
	}

	const newOpen = new Set(fl.openFolders)
	ancestors.forEach((a) => newOpen.add(a))
	fl.openFolders = Array.from(newOpen)

	// 5. Wait for the target item to actually be in the DOM. The `openFolders`
	//    setter above triggers a re-render that expands every ancestor folder
	//    and loads its children via async IIFEs (`readAndOrderDirectory`), so
	//    the target leaf only appears once its parent folder's load resolves.
	//    A short one-shot settle (the old approach) would time out while the
	//    parent was still loading and give up -> no scroll, no flash. Instead
	//    we poll until the node exists (up to ~6s), then do a brief layout
	//    stabilization wait so the container height stops shifting before we
	//    scroll.
	const frames = (n) => new Promise((r) => {
		const step = () => (n-- <= 0 ? r() : requestAnimationFrame(step))
		step()
	})
	// Look up the target with a *contains* title selector rather than an
	// exact match: the path we were given can differ from the item `title`
	// by a leading "/" (titles are built from the workspace root, no leading
	// slash), so we trim the leading slash above and match on the remainder.
	// A contains match is also tolerant of any other prefix drift.
	const byPath = () => fl.querySelector(`ui-file-item[title*="${norm}"]`)
	const el = await (async () => {
		const deadline = Date.now() + 6000
		while (Date.now() < deadline) {
			if (byPath()) break
			await frames(1)
		}
		// The target's own subtree is rendered; give the layout a couple of
		// frames to settle so the scroll offset we compute is stable.
		await frames(3)
		return byPath()
	})()
	if (el) {
		// 6. Scroll the file list container (fl is the scrollable element, per
		//    `ui-sidebar-panel > ui-file-list { overflow-y: auto }`) so the
		//    target ends up centered. A direct offset scroll is deterministic
		//    and can't be interrupted the way `scrollIntoView` can by
		//    in-flight layout shifts.
		const cRect = fl.getBoundingClientRect()
		const eRect = el.getBoundingClientRect()
		const top = fl.scrollTop + (eRect.top - cRect.top) - (fl.clientHeight - eRect.height) / 2
		fl.scrollTo({ top: Math.max(0, top), behavior: "smooth" })

		// 7. Flash the target. A late cascading `_render` can rebuild the
		//    subtree and silently drop the class, so re-query the node before
		//    adding it and restart the animation via a forced reflow. We do not
		//    call `el.focus()`: the ripple and `:focus` background would
		//    compete with the flash.
		const flash = () => {
			const node = byPath()
			if (!node) return
			node.classList.remove("reveal-flash")
			void node.offsetWidth // restart the keyframe animation
			node.classList.add("reveal-flash")
			setTimeout(() => {
				const n = byPath()
				if (n) n.classList.remove("reveal-flash")
			}, 1400)
		}
		flash()
		// Guard: if a late sibling folder finishes loading and its cascading
		// `_render` rebuilds the subtree (dropping the class), re-apply the
		// flash once more so the target is still highlighted.
		setTimeout(flash, 900)
	}
}

fileMenu.click = folderMenu.click = topfolderMenu.click = async (action) => {
	const file = _contextItem
	if (!file) return
	const filePath = file.path || file.name;

	switch (action) {
		case "reveal":
			// "Open Files Here": reveal this file in the sidebar file list.
			await revealInFileList(filePath)
			break
		case "md-preview":
			// Switch the file's editor tab to the markdown preview view. If the
			// file is not open yet (filelist context), open it first — openFileHandle
			// reuses an existing tab when one matches. Then set viewMode and re-click
			// the tab so updateEditorUI re-runs against the new viewMode.
			{
				const normPath = (p) => p ? p.replace(/\\/g, '/') : '';
				const targetPath = normPath(filePath);
				const findTab = () => {
					for (const tabBar of [leftTabs, rightTabs]) {
						for (const tab of tabBar.tabs) {
							const n = normPath(tab.config?.path);
							if (n && (n === targetPath || n.endsWith('/' + targetPath) || targetPath.endsWith('/' + n))) return tab;
						}
					}
					return null;
				};
				let tab = findTab();
				if (!tab) {
					await openFileHandle(filePath, filePath);
					tab = findTab();
					if (!tab) break;
				}
				tab.config.viewMode = "preview";
				tab.click();
			}
			break
		case "html-preview":
			// Switch the file's editor tab to the HTML preview view (sandboxed
			// iframe). Mirrors "md-preview": open the file first if it is not
			// already open, then set viewMode and re-click the tab so
			// updateEditorUI re-runs against the new viewMode.
			{
				const normPath = (p) => p ? p.replace(/\\/g, '/') : '';
				const targetPath = normPath(filePath);
				const findTab = () => {
					for (const tabBar of [leftTabs, rightTabs]) {
						for (const tab of tabBar.tabs) {
							const n = normPath(tab.config?.path);
							if (n && (n === targetPath || n.endsWith('/' + targetPath) || targetPath.endsWith('/' + n))) return tab;
						}
					}
					return null;
				};
				let tab = findTab();
				if (!tab) {
					await openFileHandle(filePath, filePath);
					tab = findTab();
					if (!tab) break;
				}
				tab.config.viewMode = "preview";
				tab.click();
			}
			break
		case "info":
			try {
				const info = await conduitClient.wsFileInfo(filePath);
				if (info.error) {
					throw new Error(info.error);
				}
				const data = info.data;
				const htmlContent = `
					<table style="width: 100%; border-collapse: collapse; margin-top: 10px;">
						<tr>
							<td style="padding: 8px 4px; font-weight: bold; border-bottom: 1px solid var(--border-color, #eee); width: 100px;">Type</td>
							<td style="padding: 8px 4px; border-bottom: 1px solid var(--border-color, #eee);">${data.isDir ? 'Folder' : 'File'}</td>
						</tr>
						<tr>
							<td style="padding: 8px 4px; font-weight: bold; border-bottom: 1px solid var(--border-color, #eee);">Size</td>
							<td style="padding: 8px 4px; border-bottom: 1px solid var(--border-color, #eee);">${data.sizeFormatted} (${data.size.toLocaleString()} bytes)</td>
						</tr>
						<tr>
							<td style="padding: 8px 4px; font-weight: bold; border-bottom: 1px solid var(--border-color, #eee);">Path</td>
							<td style="padding: 8px 4px; border-bottom: 1px solid var(--border-color, #eee); word-break: break-all; font-family: monospace;">${data.path}</td>
						</tr>
						<tr>
							<td style="padding: 8px 4px; font-weight: bold; border-bottom: 1px solid var(--border-color, #eee);">Full Path</td>
							<td style="padding: 8px 4px; border-bottom: 1px solid var(--border-color, #eee); word-break: break-all; font-family: monospace;">${data.fullPath}</td>
						</tr>
						<tr>
							<td style="padding: 8px 4px; font-weight: bold; border-bottom: 1px solid var(--border-color, #eee);">Modified</td>
							<td style="padding: 8px 4px; border-bottom: 1px solid var(--border-color, #eee);">${data.modTimeStr}</td>
						</tr>
						<tr>
							<td style="padding: 8px 4px; font-weight: bold; border-bottom: 1px solid var(--border-color, #eee);">Git Status</td>
							<td style="padding: 8px 4px; border-bottom: 1px solid var(--border-color, #eee); font-family: monospace;">${data.gitStatus}</td>
						</tr>
					</table>
				`;
				Modal.notice(htmlContent, `${file.name} Information`);
			} catch (e) {
				Modal.notice(`Failed to get file info: ${e.message}`, "Error");
			}
			break;
		case "terminal":
			{
				// Open a terminal in the target directory. For editor tabs the
				// directory is pre-resolved (terminalDir). For filelist items we
				// derive it from `item.path`, which is relative to the backend root
				// (e.g. "repo/dev.jakbox.cadence/src/main.mjs") — the same base the
				// backend resolves `dir` against (filepath.Abs). A folder opens in
				// itself; a file opens in its parent directory.
				let dir = file.terminalDir
				if (!dir) {
					const absolutePath = file.fullPath || file.path || filePath
					dir = file.isDir ? absolutePath : absolutePath.substring(0, absolutePath.lastIndexOf('/'))
				}
				const tm = window.terminalManager
				if (!tm) break
				// If a standalone terminal window is open, route the terminal there
				// instead of the in-app panel. Fall back to the panel if none answers.
				const sync = window.terminalSync
				if (sync && sync.hasStandalone()) {
					sync.openInStandaloneWindow(dir).then(routed => {
						if (!routed) {
							if (ui.toggleDrawer) ui.toggleDrawer(true)
							tm._pendingDir = dir
							tm.createNewTerminalSession()
						}
					})
					break
				}
				if (ui.toggleDrawer) ui.toggleDrawer(true)
				tm._pendingDir = dir
				tm.createNewTerminalSession()
			}
			break;
		case "remove":
			for (let i = 0; i < workspace.folders.length; i++) {
				if (workspace.folders[i] === filePath) {
					workspace.folders.splice(i, 1)
					i--
				}
			}
			saveWorkspace()
			ui.showSidebar()
			break
		case "refresh":
			try {
				await fileList.refreshFolder(filePath);
			} catch (e) {
				Modal.notice(`Failed to refresh folder: ${e.message}`, "Error");
			}
			break
		case "newfile":
			const newFileName = await Modal.prompt("", "New File Name", "");
			if (!newFileName) return;
			const newFilePath = `${filePath}/${newFileName}`;
			try {
				await conduitClient.wsWrite(newFilePath, btoa("")); // Create empty file
				fileList?.addFileToIndex?.(newFilePath);
				await fileList.refreshFolder(filePath);
				await openFileHandle(newFilePath, newFilePath);
			} catch (e) {
				Modal.notice(`Failed to create file: ${e.message}`, "Error");
			}
			break;
		case "rename":
			const newName = await Modal.prompt("", `Rename ${file.isDir ? 'folder' : 'file'}`, file.name);
			if (!newName || newName === file.name) return;
			const parentPathRename = filePath.substring(0, filePath.lastIndexOf('/'));
			const newPath = parentPathRename ? `${parentPathRename}/${newName}` : newName;
			try {
				await conduitClient.wsRename(filePath, newPath);
				await fileList.refreshFolder(parentPathRename || ".");
			} catch (e) {
				Modal.notice(`Failed to rename: ${e.message}`, "Error");
			}
			break;
		case "delete":
			const confirmed = await Modal.confirm(`Are you sure you want to delete ${file.isDir ? 'folder' : 'file'} <strong>${file.name}</strong>?`, "Confirm Deletion");
			if (confirmed) {
				try {
					await conduitClient.wsDelete(filePath);
					// If this was an open tab, close it
					const tabsToCloseLeft = [];
					const tabsToCloseRight = [];
					const normalizePath = (p) => {
						if (!p) return "";
						return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '').replace(/\/$/, '');
					};
					const checkAndAddTab = (tab, isDir, path) => {
						const tabPath = tab.config?.path;
						if (!tabPath) return false;
						const normTab = normalizePath(tabPath);
						const normPath = normalizePath(path);
						if (isDir) {
							return normTab === normPath || normTab.startsWith(normPath + '/') || normTab.endsWith('/' + normPath) || normTab.includes('/' + normPath + '/');
						} else {
							return normTab === normPath || normTab.endsWith('/' + normPath) || normPath.endsWith('/' + normTab);
						}
					};

					for (const tab of leftTabs.tabs) {
						if (checkAndAddTab(tab, file.isDir, filePath)) {
							tabsToCloseLeft.push(tab);
						}
					}
					for (const tab of rightTabs.tabs) {
						if (checkAndAddTab(tab, file.isDir, filePath)) {
							tabsToCloseRight.push(tab);
						}
					}

					for (const tab of tabsToCloseLeft) {
						await closeTab(leftTabs, { tab }, true);
					}
					for (const tab of tabsToCloseRight) {
						await closeTab(rightTabs, { tab }, true);
					}
					const parentPathDelete = filePath.substring(0, filePath.lastIndexOf('/'));
					await fileList.refreshFolder(parentPathDelete || ".");
				} catch (e) {
					Modal.notice(`Failed to delete: ${e.message}`, "Error");
				}
			}
			break;
	}
}

// Resolve the directory a terminal should open in for a given editor tab.
// Folder tabs open in the folder itself; file tabs open in the file's parent
// directory. Falls back to the workspace's first root folder.
const resolveTabDir = (tab) => {
	const config = tab?.config
	if (!config) return ""
	const rawPath = config.handle?.path || config.fileItem?.path || config.path || (typeof config.folder === "string" ? config.folder : null)
	if (!rawPath || typeof rawPath !== "string") return ""
	const normalized = rawPath.replace(/\\/g, "/")
	if (config.isDir || config.handle?.isDir) return normalized
	const parts = normalized.split("/")
	parts.pop()
	return parts.join("/")
}

// Determine whether an editor tab represents a real file or folder (as opposed
// to a settings / plan-tasks / diff / scratch tab).
const isFileTab = (tab) => {
	const config = tab?.config
	if (!config) return false
	if (config.isDir) return true
	const path = config.path
	return typeof path === "string" && (path.includes("/") || /\.[a-z0-9]{1,8}$/i.test(path))
}

const handleFileContextMenu = (e) => {
	let menu = folderMenu
	_contextFromTab = false

	// Editor file/folder tabs reuse the filelist context menus. The TabBar sets
	// `e.tab` on the context event; we build a synthetic item so the shared
	// click handler (which reads the module-scope `_contextItem`) works for both.
	if (e.tab && e.tab.config) {
		_contextFromTab = true
		const tab = e.tab
		if (!isFileTab(tab)) return // settings / plan / diff / scratch tabs: no menu
		const isDir = !!(tab.config.isDir || tab.config.handle?.isDir)
		// `path` is the tab's OWN path (file or folder) so info/rename/delete
		// target the right node. `terminalDir` is the directory a terminal should
		// open in: a folder opens in itself, a file opens in its parent dir.
		const ownPath = tab.config.path
		const dir = resolveTabDir(tab)
		const item = {
			name: tab.config.name,
			path: ownPath,
			isDir,
			terminalDir: dir,
		}
		_contextItem = item
		// Only a folder can be a top-level workspace root; a file never is.
		if (isDir && workspace.folders.includes(ownPath)) {
			menu = topfolderMenu
		} else if (isDir) {
			menu = folderMenu
		} else {
			menu = fileMenu
		}
		// "Open Files Here" only makes sense for a file opened from the editor
		// tab bar (the filelist already shows the file in place). The item lives
		// in the file context menu, so it is only relevant when menu === fileMenu.
		_setRevealVisible(menu === fileMenu)
		// "Preview" is offered for markdown files from the editor tab bar.
		_setPreviewVisible(menu === fileMenu && !isDir && _isMarkdownPath(ownPath))
		// "Preview" is also offered for HTML files (sandboxed iframe preview).
		_setHtmlPreviewVisible(menu === fileMenu && !isDir && _isHtmlPath(ownPath))
		return menu.showAt(e)
	}

	const fileItem = e.srcElement.closest("ui-file-item")
	if (!fileItem) return
	_contextItem = fileItem.item
	_setRevealVisible(false) // from the filelist: the file is already visible
	// "Preview" from the filelist: open the markdown file in an editor tab and
	// switch it to preview mode (the click handler opens it if not yet open).
	const listItemPath = fileItem.item.path || fileItem.item.name
	_setPreviewVisible(fileItem?.item?.isDir === false && _isMarkdownPath(listItemPath))
	_setHtmlPreviewVisible(fileItem?.item?.isDir === false && _isHtmlPath(listItemPath))
	if (workspace.folders.includes(fileItem.item.path || fileItem.item)) {
		menu = topfolderMenu
	} else {
		if (fileItem?.item?.isDir === false) {
			menu = fileMenu
		} else {
			menu = folderMenu
		}
	}
	menu.showAt(e)
}

fileList.context = handleFileContextMenu

// Cross-bind the editor file/folder tabs to the same filelist context menus.
// The TabBar sets `e.tab` on the context event; the unified handler above
// builds a synthetic item and picks the right menu. Settings / plan / diff /
// scratch tabs are filtered out (no menu shown).
leftTabs.context = rightTabs.context = handleFileContextMenu

fileList.expand = (item) => {
	for (const tab of leftTabs.tabs) {
		fileList.active = tab.config.handle
		if (tab._changed) {
			fileList.activeItem.changed = true
		}
	}
	fileList.active = currentTabs?.activeTab?.config?.handle
}

// True when a tab's .md/.markdown content can be shown in the markdown
// preview panel. The in-memory "History preview" tab (path "history_preview",
// opened by ALT+H / the "View History Summary" menu action) is read-only and
// always opens in viewMode "preview", so it is allowed here even though it is
// not a real .md file.
const isMarkdownPreviewable = (tab) => {
	if (tab.config.path === "history_preview") return true
	const n = (tab.config.name || "").toLowerCase()
	return n.endsWith(".md") || n.endsWith(".markdown")
}

// True when a tab's .html/.htm content can be rendered in the HTML preview
// panel (a sandboxed iframe).
const isHtmlPreviewable = (tab) => {
	const n = (tab.config.name || "").toLowerCase()
	return n.endsWith(".html") || n.endsWith(".htm")
}

const updateEditorUI = async (targetEditor, targetMediaView, tab) => {
	const holder = targetEditor === leftEdit ? ui.leftHolder : ui.rightHolder
	
	const outgoingViewMode = tab.config._lastViewMode || "edit";
	tab.config._lastViewMode = tab.config.viewMode;

	const isSameTab = tab.config.session && targetEditor.getSession() === tab.config.session;
	if (isSameTab) {
		if (outgoingViewMode === "edit" && tab.config.session) {
			const scrollTop = targetEditor.getSession().getScrollTop();
			const scrollLeft = targetEditor.getSession().getScrollLeft();
			if (tab.config.leftSession) {
				tab.config.leftSession.setScrollTop(scrollTop);
				tab.config.leftSession.setScrollLeft(scrollLeft);
			}
			if (tab.config.rightSession) {
				tab.config.rightSession.setScrollTop(scrollTop);
				tab.config.rightSession.setScrollLeft(scrollLeft);
			}
		} else if (outgoingViewMode === "diff" && holder.diffView && holder.diffView.leftEditor) {
			const scrollTop = holder.diffView.leftEditor.getSession().getScrollTop();
			const scrollLeft = holder.diffView.leftEditor.getSession().getScrollLeft();
			if (tab.config.session) {
				tab.config.session.setScrollTop(scrollTop);
				tab.config.session.setScrollLeft(scrollLeft);
			}
		}
	}

	const hideAllViews = () => {
		if (holder.planTasksView) holder.planTasksView.style.display = "none"
		if (holder.agentConfigView) holder.agentConfigView.style.display = "none"
		if (holder.workspaceSettingsView) holder.workspaceSettingsView.style.display = "none"
		if (holder.terminalSettingsView) holder.terminalSettingsView.style.display = "none"
		if (holder.editorSettingsView) holder.editorSettingsView.style.display = "none"
		if (holder.diffView) holder.diffView.style.display = "none"
		if (holder.previewView) holder.previewView.style.display = "none"
		if (holder.htmlPreviewView) holder.htmlPreviewView.style.display = "none"
		targetEditor.container.style.display = "none"
		targetMediaView.style.display = "none"
	}
	hideAllViews()

	if (tab.config.viewMode === "diff") {
		if (holder.diffView) {
			holder.diffView.style.display = "block"
			await holder.diffView.update(tab.config.path, tab.config.backupId, tab)
		}
		return;
	}

	// Markdown preview mode: meaningful for .md files (see isMarkdownPreviewable).
	if (tab.config.viewMode === "preview" && isMarkdownPreviewable(tab) && holder.previewView) {
		holder.previewView.style.display = "block"
		// Allow the panel to click back into the editor.
		holder.previewView.onEdit = () => {
			tab.config.viewMode = "edit"
			tab.click()
		}
		holder.previewView.update(tab)
		return;
	}

	// HTML preview mode: render the page in a sandboxed iframe for .html/.htm
	// files (see isHtmlPreviewable). Toggled from the header "Preview" button,
	// the file context menu, or ALT+P (see `toggle-md-preview`).
	if (tab.config.viewMode === "preview" && isHtmlPreviewable(tab) && holder.htmlPreviewView) {
		holder.htmlPreviewView.style.display = "block"
		// Allow the panel to click back into the editor.
		holder.htmlPreviewView.onEdit = () => {
			tab.config.viewMode = "edit"
			tab.click()
		}
		holder.htmlPreviewView.update(tab)
		return;
	}

	if (tab.config.mode.mode === "plan_tasks") {
		if (holder.planTasksView) {
			holder.planTasksView.style.display = "block"
			renderPlanTasksView(holder.planTasksView)
		}
	} else if (tab.config.mode.mode === "agent_config") {
		if (holder.agentConfigView) {
			holder.agentConfigView.style.display = "block"
			holder.agentConfigView.update()
		}
	} else if (tab.config.mode.mode === "workspace_settings") {
		if (holder.workspaceSettingsView) {
			holder.workspaceSettingsView.style.display = "block"
			renderWorkspaceSettingsView(holder.workspaceSettingsView)
		}
	} else if (tab.config.mode.mode === "terminal_settings") {
		if (holder.terminalSettingsView) {
			holder.terminalSettingsView.style.display = "block"
			await renderTerminalSettingsView(holder.terminalSettingsView)
		}
	} else if (tab.config.mode.mode === "editor_settings") {
		if (holder.editorSettingsView) {
			holder.editorSettingsView.style.display = "block"
			renderEditorSettingsView(holder.editorSettingsView)
		}
	} else if (tab.config.mode.mode === "diff") {
		if (holder.diffView) {
			holder.diffView.style.display = "block"
			await holder.diffView.update(tab.config.mode.filePath, tab.config.mode.backupId, tab)
		}
	} else if (tab.config.mode.mode === "media") {
		targetMediaView.style.display = "block"

		let imageUrl
		if (tab.config.dataUrl) {
			// Ephemeral in-memory image (e.g. an AI chat attachment) — no disk read.
			imageUrl = tab.config.dataUrl
		} else {
			let data = tab.config.rawData
			if (!data) {
				const fileData = await conduitClient.wsRead(tab.config.path)
				data = fileData.data
			}
			imageUrl = `data:image/${tab.config.path.split(".").pop()};base64,${data}`
		}
		targetMediaView.setImage(imageUrl)
	} else {
		targetEditor.container.style.display = "block"
		targetEditor.setSession(tab.config.session)
		targetEditor.focus()
	}
	// setCurrentEditor(targetEditor);
	fileList.active = tab.config.handle
	tab.scrollIntoViewIfNeeded()
	tab.parentElement.scrollTop = 0
	updateThemeAndMode()
	if (tab.changed && fileList.activeItem) {
		fileList.activeItem.changed = true
	}
}

// Re-render the preview panel (markdown / HTML / image) currently shown for
// `tab` after its on-disk content has been reloaded.
//
// Preview panels are per-holder and single — each side renders only its *active*
// tab. For a background tab there is nothing on screen to refresh, so this is a
// deliberate no-op for non-active tabs (their session is already updated, so a
// later tab switch shows the fresh content).
const rerenderTabPreview = async (tab) => {
	const side = tab.config.side
	const targetEditor = side === "right" ? rightEdit : leftEdit
	const targetMediaView = side === "right" ? ui.rightMedia : ui.leftMedia
	const targetTabs = side === "right" ? window.ui?.rightTabs : window.ui?.leftTabs

	if (targetTabs && targetTabs.activeTab !== tab) {
		return // background tab — no visible preview to update
	}

	try {
		// `updateEditorUI` is the single authoritative renderer: it re-renders
		// whichever view (md / html / image / edit) is active for this tab, all
		// from the freshly-reloaded session / on-disk bytes.
		await updateEditorUI(targetEditor, targetMediaView, tab)
	} catch (error) {
		console.error("Error re-rendering preview after reload:", tab.config.name, error)
	}
}

leftTabs.click = async (event) => {
	const tab = event.tab
	setCurrentEditor(leftEdit)
	await updateEditorUI(leftEdit, ui.leftMedia, tab)
	// Check if the file has been modified externally and show notice
	if (tab.config.fileModified) {
		ui.showFileModifiedNotice(tab, "left")
		ui.hideAgentEditsNotice("left")
	} else {
		ui.hideFileModifiedNotice("left") // Hide if not modified
		ui.updateAgentEditsNotice(tab)
	}
	if (ui.leftHolder && ui.leftHolder.updateNoticeBar) {
		await ui.leftHolder.updateNoticeBar(tab)
	}
	saveWorkspace()
}

rightTabs.click = async (event) => {
	const tab = event.tab
	setCurrentEditor(rightEdit)
	await updateEditorUI(rightEdit, ui.rightMedia, tab)
	// Check if the file has been modified externally and show notice
	if (tab.config.fileModified) {
		ui.showFileModifiedNotice(tab, "right")
		ui.hideAgentEditsNotice("right")
	} else {
		ui.hideFileModifiedNotice("right") // Hide if not modified
		ui.updateAgentEditsNotice(tab)
	}
	if (ui.rightHolder && ui.rightHolder.updateNoticeBar) {
		await ui.rightHolder.updateNoticeBar(tab)
	}
	saveWorkspace()
}

const closeTab = async (targetTabs, event, force = false) => {
	const tab = event.tab
	if (!force && tab.changed) {
		const confirmed = await window.modal.confirm(
			"This file has unsaved changes. Are you sure you want to close it?",
			"Unsaved Changes"
		)
		if (!confirmed) {
			return
		}
	}

	// If the tab is a media file, revoke the object URL
	if (tab.config.mode.mode === "media") {
		if (targetTabs === leftTabs && ui.leftMedia.style.backgroundImage) {
			const imageUrl = ui.leftMedia.style.backgroundImage.replace(/url\("|"\)/g, "")
			URL.revokeObjectURL(imageUrl)
		} else if (targetTabs === rightTabs && ui.rightMedia.style.backgroundImage) {
			const imageUrl = ui.rightMedia.style.backgroundImage.replace(/url\("|"\)/g, "")
			URL.revokeObjectURL(imageUrl)
		}
	}

	// remove from workspace recent files
	for (let i = 0; i < workspace.files.length; i++) {
		if (workspace.files[i].handle == tab.config.handle) {
			workspace.files.splice(i, 1)
			i--
		}
	}

	fileList.inactive = tab.config.handle

	unobserveFile(tab.config.handle) // Stop observing the file

	tab.tabBar.remove(tab)
	// targetTabs.remove(tab);
	if(tab?.config?.session?.destroy) tab.config.session.destroy()
	
	saveWorkspace()
}

leftTabs.close = (event) => {
	closeTab(leftTabs, event)
}

rightTabs.close = (event) => {
	closeTab(rightTabs, event)
}

window.closeTab = closeTab;

const defaultTab = (targetTabs) => {
	if (!targetTabs) {
		targetTabs = ui.currentTabs
	}
	const defaultSession = ace.createEditSession("", "") // Already defined
	const tab = targetTabs.add({
		name: "untitled",
		mode: { mode: "" },
		session: defaultSession,
		defaultStatusIcon: "description",
	})
	setupSessionChangeListener(defaultSession, tab)

	// Determine which editor and media view to use based on the targetTabs
	let editorToUse = leftEdit
	let mediaViewToUse = leftMedia

	if (targetTabs === rightTabs) {
		editorToUse = rightEdit
		mediaViewToUse = rightMedia
	}

	editorToUse.setSession(defaultSession)
	execCommandEditorOptions()
	tab.click()
}

// fileActions.hook="bottom";
const restoreWorkspaceContent = async () => {
	if (restoreInProgress) return
	if (!conduitClient.isConnected) {
		console.debug("restoreWorkspaceContent: WebSocket not connected, waiting...")
		if (!restoreWaitingForConnect) {
			restoreWaitingForConnect = true
			const onConnect = () => {
				conduitClient.off("connect", onConnect)
				restoreWaitingForConnect = false
				restoreWorkspaceContent()
			}
			conduitClient.on("connect", onConnect)
		}
		return
	}
	restoreInProgress = true
	try {
		fileList.openFolders = workspace.openFolders

		// Check if split view needs to be enabled
		let enableSplitView = false
		for (const file of workspace.files) {
			if (file.side === "right") {
				enableSplitView = true
				break
			}
		}
		if (workspace.planTasksSide === "right") {
			enableSplitView = true
		}

		if (enableSplitView) {
			if (!document.body.classList.contains("showSplitView")) {
				ui.toggleSplitView() // Enable split view if needed
			}
		}

		fileOpen.text = "Add Folder to Workspace"
		await fileList.refreshAll()

		if (workspace.files.length > 0) {
			const missingFiles = []
			for (const file of workspace.files) {
				try {
					console.debug(`restoreWorkspaceContent: Opening ${file.path} on ${file.side}`)
					await openFileHandle(file.handle, file.path, file.side === "right" ? rightEdit : leftEdit)
					fileList.active = file.handle
				} catch (e) {
					console.warn(`Failed to open file ${file.path}: ${e.message}`)
					missingFiles.push(file.path)
				}
			}
            console.debug("restoreWorkspaceContent: Finished opening files.")

			// Restore the open/edited status icons for all tabs
			for (const tab of leftTabs.tabs) {
				fileList.active = tab.config.handle
				if (tab.changed && fileList.activeItem) {
					fileList.activeItem.changed = true
				}
			}
			for (const tab of rightTabs.tabs) {
				fileList.active = tab.config.handle
				if (tab.changed && fileList.activeItem) {
					fileList.activeItem.changed = true
				}
			}
			fileList.active = currentTabs?.activeTab?.config?.handle

			// Remove missing files from workspace.files
			workspace.files = workspace.files.filter((file) => !missingFiles.includes(file.path))
		}

		if (workspace.agentConfigSide) {
			const targetEditor = workspace.agentConfigSide === "right" ? rightEdit : leftEdit
			openAgentConfig(targetEditor)
		}

		if (workspace.planTasksSide) {
			const targetEditor = workspace.planTasksSide === "right" ? rightEdit : leftEdit
			openPlanAndTaskList(targetEditor)
		}

		if (workspace.workspaceSettingsSide) {
			const targetEditor = workspace.workspaceSettingsSide === "right" ? rightEdit : leftEdit
			openWorkspaceSettings(targetEditor)
		}

		if (workspace.terminalSettingsSide) {
			const targetEditor = workspace.terminalSettingsSide === "right" ? rightEdit : leftEdit
			openTerminalSettings(targetEditor)
		}

		if (workspace.editorSettingsSide) {
			const targetEditor = workspace.editorSettingsSide === "right" ? rightEdit : leftEdit
			openEditorSettings(targetEditor)
		}

		// --- Tab Restoration Logic ---
		if (workspace.activeEditorTabHandle) {
			const clean = (p) => p ? p.replace(/\\/g, '/').replace(/^\//, '') : '';
			const targetHandle = clean(workspace.activeEditorTabHandle);
			
			const activeTab = leftTabs.tabs.find(t => clean(t.config.handle) === targetHandle) ||
				rightTabs.tabs.find(t => clean(t.config.handle) === targetHandle);

			if (activeTab) {
				console.warn(`restoring active tab: ${workspace.activeEditorTabHandle}`);
				activeTab.click();
			} else {
				console.log(`Active tab ${workspace.activeEditorTabHandle} not found in open tabs.`);
			}
		} else {
			// If no specific active tab is saved, ensure at least one default tab exists in the editor
			const defaultEditor = leftTabs.tabs.length > 0 ? leftTabs : rightTabs;
			if (defaultEditor.tabs.length === 0) {
				defaultTab(defaultEditor);
			}
		}
		// -----------------------------

		ui.showSidebar(1)
		restoreInProgress = false
		saveWorkspace()
	} finally {
		restoreInProgress = false
	}
}

fileOpen.icon = "create_new_folder"
fileOpen.title = "Add Folder to Workspace"
fileActions.append(fileOpen)

if (workspace.folders.length > 0) {
	fileOpen.text = "Add Folder"
}

fileOpen.on("click", async () => {
	const path = await promptAddFolder()
	if (!path) return

	let addToFolders = true
	workspace.folders.forEach((handle) => {
		if (handle == path) {
			addToFolders = false
		}
	})
	if (addToFolders) workspace.folders.push(path)
	updateFileListBackground()
	saveWorkspace()
	ui.showSidebar()
})

const keyBinds = [
	{
		target: "app",
		name: "showKeyboardShortcuts",
		bindKey: { win: "Ctrl+Alt+K", mac: "Command+Alt+K" },
		exec: function () {
			ace.config.loadModule("ace/ext/keybinding_menu", function (module) {
				module.init(leftEdit)
				currentEditor.showKeyboardShortcuts()
			})
		},
	},
	{
		target: "app",
		name: "find",
		bindKey: { win: "Ctrl+F", mac: "Command+F" },
		exec: () => {
			window.ui.omnibox("find")
		},
	},
	{
		target: "app",
		name: "find-next",
		bindKey: { win: "F3", mac: "F3" },
		exec: () => {
			currentEditor.execCommand("findnext")
		},
	},
	{
		target: "editor",
		name: "collapselines",
		bindKey: { win: "Ctrl+Shift+J", mac: "Command+Shift+J" },
		exec: () => {
			currentEditor.execCommand("joinlines")
		},
	},
	{
		target: "app",
		name: "toggleSearchSidebar",
		bindKey: { win: "Ctrl+Shift+F", mac: "Command+Shift+F" },
		exec: () => {
			execCommandToggleSidebarPanel("find_in_page")
		},
	},
	{
		target: "app",
		name: "find-regex",
		bindKey: { win: "Ctrl+Alt+F", mac: "Command+Alt+F" },
		exec: () => {
			window.ui.omnibox("regex")
		},
	},
	{
		target: "app",
		name: "find-regex-multiline",
		bindKey: { win: "Ctrl+Shift+Alt+F", mac: "Command+Shift+Alt+F" },
		exec: () => {
			window.ui.omnibox("regex-m")
		},
	},
	{
		target: "app",
		name: "goto",
		bindKey: { win: "Ctrl+G", mac: "Command+G" },
		exec: () => {
			window.ui.omnibox("goto")
		},
	},
	{
		target: "editor",
		name: "lookup",
		bindKey: { win: "Ctrl+L", mac: "Command+L" },
		exec: () => {
			window.ui.omnibox("lookup")
		},
	},
	{
		target: "app",
		name: "toggle-diff-view",
		bindKey: { win: "Alt+D", mac: "Option+D" },
		exec: () => {
			const activeTab = currentTabs?.activeTab;
			if (activeTab && activeTab.config && activeTab.config.path !== "plan_tasks") {
				const isDiff = activeTab.config.viewMode === "diff";
				if (!isDiff) {
					const session = activeTab.config.sourceSession || window.ui?.aiManager?.activeSession;
					const path = activeTab.config.path;
					if (session && session.modifiedFiles) {
						const matchedKey = Object.keys(session.modifiedFiles).find(k => {
							const normalize = (p) => p ? p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\//, '').replace(/\/$/, '') : '';
							const n1 = normalize(k);
							const n2 = normalize(path);
							return n1 && n2 && (n1 === n2 || n1.endsWith('/' + n2) || n2.endsWith('/' + n1));
						});
						if (matchedKey && session.modifiedFiles[matchedKey].length > 0) {
							const backups = session.modifiedFiles[matchedKey];
							activeTab.config.backupId = backups[backups.length - 1].backupId;
						}
					}
					activeTab.config.viewMode = "diff";
				} else {
					activeTab.config.viewMode = "edit";
				}
				activeTab.click();
			}
		}
	},
	{
		target: "app",
		name: "toggle-md-preview",
		bindKey: { win: "Alt+P", mac: "Option+P" },
		exec: () => {
			const activeTab = currentTabs?.activeTab;
			if (!activeTab || !activeTab.config) return;
		// Meaningful for markdown files (rendered preview) and HTML files
		// (sandboxed iframe preview), both with a live session. The read-only
		// "History preview" tab (ALT+H) is always shown rendered, never raw.
		const name = (activeTab.config.name || "").toLowerCase();
		const isMd = name.endsWith(".md") || name.endsWith(".markdown");
		const isHtml = name.endsWith(".html") || name.endsWith(".htm");
		if ((!isMd && !isHtml) || !activeTab.config.session) return;
			const isPreview = activeTab.config.viewMode === "preview";
			activeTab.config.viewMode = isPreview ? "edit" : "preview";
			activeTab.click();
		}
	},
	{
		target: "app",
		name: "showAllCommands",
		bindKey: { win: "Ctrl+Shift+P", mac: "Command+Shift+P" },
		exec: () => {
			currentEditor.execCommand("openCommandPallete")
		},
	},
	{
		target: "editor",
		name: "prettify",
		bindKey: { win: "Ctrl+Shift+I", mac: "Command+Shift+I" },
		exec: () => {
			execCommandPrettify()
		},
	},
	{
		target: "editor",
		name: "validateSyntax",
		bindKey: { win: "Ctrl+Shift+V", mac: "Command+Shift+V" },
		exec: () => {
			execCommandValidateSyntax()
		},
	},
	{
		target: "editor",
		name: "validateSyntaxAlt",
		bindKey: { win: "Alt+V", mac: "Alt+V" },
		exec: () => {
			execCommandValidateSyntax()
		},
	},
	{
		target: "app",
		name: "next-buffer",
		bindKey: { win: "Ctrl+Tab", mac: "Ctrl+Tab" },
		exec: execCommandNextBuffer,
	},
	{
		target: "app",
		name: "prev-buffer",
		bindKey: { win: "Ctrl+Shift+Tab", mac: "Ctrl+Shift+Tab" },
		exec: execCommandPrevBuffer,
	},
	{
		target: "app",
		name: "newFile",
		bindKey: { win: "Ctrl+N", mac: "Command+N" },
		exec: execCommandNewFile,
	},
	{
		target: "app",
		name: "newWindow",
		bindKey: { win: "Ctrl+Shift+N", mac: "Command+Shift+N" },
		exec: execCommandNewWindow,
	},
	{
		target: "app",
		name: "openFile",
		bindKey: { win: "Ctrl+O", mac: "Command+O" },
		exec: execCommandOpen,
	},
	{
		target: "app",
		name: "saveFile",
		bindKey: { win: "Ctrl+S", mac: "Command+S" },
		exec: execCommandSave,
	},
	{
		target: "app",
		name: "saveFileAs",
		bindKey: { win: "Ctrl+Shift+S", mac: "Command+Shift+S" },
		exec: execCommandSaveAs,
	},
	{
		target: "app",
		name: "showEditorSettings",
		exec: () => {
			openEditorSettings(currentEditor)
		},
	},
	{
		target: "app",
		name: "closeFile",
		bindKey: { win: "Ctrl+W", mac: "Command+W" },
		exec: execCommandCloseActiveTab,
	},
	{
		target: "app",
		name: "toggleFolders",
		bindKey: { win: "Alt+F", mac: "Option+F" },
		exec: () => {
			execCommandToggleSidebarPanel("folder")
		},
	},
	// {
	// 	target: "app",
	// 	name: "toggleFoldersSidebar",
	// 	bindKey: { win: "Alt+Shift+S", mac: "Option+Shift+S" },
	// 	exec: execCommandToggleFolders,
	// },
	{
		target: "app",
		name: "toggleSplitView",
		bindKey: { win: "Alt+S", mac: "Option+S" },
		exec: execCommandSplitView,
	},
	{
		target: "app",
		name: "show-scratchpad",
		bindKey: { win: "Alt+N", mac: "Option+N" },
		exec: () => {
			execCommandToggleSidebarPanel("edit_note")
		},
	},
	{
		target: "app",
		name: "show-terminal",
		bindKey: { win: "Alt+T", mac: "Option+T" },
		exec: () => {
			const activeEl = document.activeElement;
			if (activeEl && activeEl.closest(".terminal-instance-container")) {
				ui.toggleDrawer(false);
				if (currentEditor) currentEditor.focus();
			} else {
				ui.toggleDrawer(true);
				// Small delay to ensure the drawer is open before attempting to focus
				setTimeout(() => {
					const terminalInput = document.querySelector(".xterm-helper-textarea");
					if (terminalInput) {
						terminalInput.focus();
					}
				}, 100);
			}
		},
	},
	{
		target: "app",
		name: "addFolder",
		exec: execCommandAddFolder,
	},
	{
		target: "app",
		name: "refeshFolders",
		exec: execCommandRefreshFolders,
	},
	{
		target: "app",
		name: "removeAllFolders",
		exec: execCommandRemoveAllFolders,
	},
	{
		target: "app",
		name: "restoreFolders",
		exec: execCommandRestoreFolders,
	},
	{
		target: "app",
		name: "refreshOpenFiles",
		bindKey: { win: "Alt+R", mac: "Option+R" },
		exec: execCommandRefreshOpenFiles,
	},
	{
		target: "app",
		name: "showAbout",
		exec: execCommandAbout,
	},
	{
		target: "app",
		name: "setTheme",
		exec: (theme) => {
			window.editors.forEach((editor) => {
				editor.setOption("theme", theme)
			})
			updateThemeAndMode(true)
		},
	},
	{
		target: "app",
		name: "setMode",
		exec: (mode) => {
			currentEditor.setOption("mode", mode)
			updateThemeAndMode(false)
		},
	},
	{
		target: "app",
		name: "hindOmniBox",
		bindKey: { win: "escape", mac: "escape" },
		exec: () => {
			window.ui.hideOmnibox()
		},
	},
	{
		target: "app",
		name: "workspaceOpen",
			exec: async (args) => {
				await sleep(400)
				if (args === workspace.id) {
					return
				}
				openWorkspace(args, true)
			},
		},
		{
			target: "app",
			name: "workspaceRename",
			exec: async () => {
				await sleep(400)
			},
		},
		{
			target: "app",
			name: "workspaceDelete",
			exec: async () => {
				await sleep(400)
				if (workspace.id !== "default") {
				const confirmed = await window.modal.confirm(
					`Are you sure you want to permanently delete the workspace "<strong>${workspace.name}</strong>"? This action cannot be undone.`,
					"Delete Workspace"
				)
				if (confirmed) {
					// set(`workspace_${workspace.id}`console.warn("DELETE", workspace)
					console.warn("DELETE", workspace)
					await workspaceClient.deleteWorkspace(workspace.id)

					// NEW: Also delete all associated AI sessions from IndexedDB
					// Note: This assumes `workspace.aiSessionsMetadata` holds all session IDs.
					for (const sessionMeta of workspace.aiSessionsMetadata) {
						await workspaceClient.deleteSession(sessionMeta.id)
					}
					// This is where a more robust orphaned session cleanup could happen if needed for truly lost sessions.

					app.workspaces.splice(app.workspaces.indexOf(workspace.id), 1)

					// reset to default
					app.workspace = "default"
					workspace.id = "default"
					saveAppConfig()
					openWorkspace("default")
				}
			} else {
				console.warn("unsupported")
			}
		},
	},
	{
		target: "app",
		name: "workspaceNew",
		exec: async () => {
			await sleep(400)
			// ensure there are no unsaved edits
			let unsaved = false
			for (const tab of leftTabs.tabs) {
				if (tab._changed) unsaved = true
			}
			if (unsaved) {
				const confirmed = await window.modal.confirm(
					"You have unsaved changes that will be lost. Are you sure you want to create a new workspace?",
					"Unsaved Changes"
				)
				if (!confirmed) {
					return
				}
			}

			let name = await window.modal.prompt("Please enter a name for the new workspace.", "New Workspace")
			if (name) {
				const id = safeString(name)
				if (app.workspaces.indexOf(id) !== -1) {
					window.modal.notice(
						`A workspace with the name "<strong>${name}</strong>" already exists. Please choose a different name.`,
						"Workspace Exists"
					)
					return
				}
				app.workspaces.push(id)
				app.workspace = id

				workspace.name = name
				workspace.id = id
				workspace.folders = []
				workspace.files = []
				workspace.ignorePaths = [".git", ".modules", "node_modules", "dist", "build"]
				workspace.openFolders = []
				// NEW: Initialize empty AI session metadata for new workspace
				updateFileListBackground()
				workspace.aiSessionsMetadata = []
				workspace.activeAiSessionId = null

				if (ui.aiManager) {
					ui.aiManager.loadSessions(workspace.aiSessionsMetadata, workspace.activeAiSessionId)
				}

				// clear the leftTabs
				while (leftTabs.tabs.length > 1) {
					leftTabs.tabs[0].close.click()
				}
				if (leftTabs.tabs[0]) leftTabs.tabs[0].close.click()

				// refresh the folder list
				await fileList.refreshAll()
				ui.showSidebar()
				
				// update the workspace menu
				// update the app config object
				saveAppConfig()
				saveWorkspace()

				updateWorkspaceSelectors()
			}
		},
	},
	{
		target: "app",
		name: "setDarkMode",
		exec: (mode) => {
			execCommandSetDarkMode(mode)
		},
	},
	{
		target: "app",
		name: "show-ai",
		bindKey: { win: "Alt+A", mac: "Option+A" },
		exec: () => {
			execCommandToggleSidebarPanel("developer_board")
		},
	},
	{
		target: "editor",
		name: "goToFile",
		exec: async (editor) => {
			let matches = null;
			let filename = "";
			if (window.ui && window.ui.activeContextMenuFileMatches) {
				matches = window.ui.activeContextMenuFileMatches;
				filename = window.ui.activeContextMenuFilename;
				window.ui.activeContextMenuFileMatches = null;
				window.ui.activeContextMenuFilename = null;
			}
			if (matches && matches.length > 0) {
				// Inline helper to open files with multi-match logic
				const handleFileOpening = async (fname, fmatches, ed) => {
					if (!fmatches || fmatches.length === 0) return;
					
					if (fmatches.length === 1) {
						await openFileHandle(fmatches[0].path, fmatches[0].path, ed);
						return;
					}
					
					// Multiple matches: look for exact name match first
					const exactMatch = fmatches.find(f => f.name === fname);
					if (exactMatch) {
						await openFileHandle(exactMatch.path, exactMatch.path, ed);
						return;
					}
					
					// Show choice modal
					const optionsHtml = fmatches.map((m, idx) => {
						return `
							<div class="file-match-option" data-idx="${idx}" style="padding: 10px; margin: 6px 0; border-radius: var(--borderRadius); cursor: pointer; background: var(--bg-hover, #2a2a2a); border: 1px solid var(--border-color, #333); transition: all 0.2s;">
								<div style="font-weight: bold; color: var(--theme); font-size: 14px;">${m.name}</div>
								<div style="font-size: 12px; color: var(--text-secondary); margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
									<code>${m.path}</code>
								</div>
							</div>
						`;
					}).join('');

					const container = document.createElement("div");
					container.innerHTML = `
						<h1>Multiple files found matching "${fname}"</h1>
						<div style="max-height: 300px; overflow-y: auto; margin-top: 12px; padding-right: 4px;">
							${optionsHtml}
						</div>
					`;

					const selectModal = new window.modal.constructor();
					selectModal.inner.appendChild(container);
					selectModal.actionBar.empty();
					const cancelBtn = new Button("Cancel");
					cancelBtn.classList.add("cancel");
					cancelBtn.on("click", () => selectModal.hide(null));
					selectModal.actionBar.append(cancelBtn);

					container.querySelectorAll('.file-match-option').forEach(el => {
						el.onclick = () => {
							const idx = parseInt(el.getAttribute('data-idx'));
							selectModal.hide(idx);
						};
					});

					const choice = await selectModal.show();
					if (choice !== null && choice >= 0) {
						await openFileHandle(fmatches[choice].path, fmatches[choice].path, ed);
					}
				};

				await handleFileOpening(filename, matches, editor);
			}
		}
	},
	{
		target: "editor",
		name: "goToDefinition",
		bindKey: { win: "Ctrl+B", mac: "Command+B" },
		exec: async (editor) => {
			let symbol = "";
			let pos = null;
			// If context menu registered an active symbol, use it, then clear it
			if (window.ui && window.ui.activeContextMenuSymbol) {
				symbol = window.ui.activeContextMenuSymbol;
				window.ui.activeContextMenuSymbol = null;
			} else {
				// Otherwise get the word under the caret/selection
				pos = editor.getCursorPosition();
				const range = editor.session.getWordRange(pos.row, pos.column);
				symbol = editor.session.getTextRange(range).trim();
			}

			// If triggering via caret/selection, check if there's a filename match
			if (pos) {
				const line = editor.session.getLine(pos.row);
				const filename = extractFilenameAtColumn(line, pos.column);
				if (filename) {
					const matches = findFileMatchesInIndex(filename);
					if (matches && matches.length > 0) {
						// Inline helper to open files with multi-match logic
						const handleFileOpening = async (fname, fmatches, ed) => {
							if (!fmatches || fmatches.length === 0) return;
							
							if (fmatches.length === 1) {
								await openFileHandle(fmatches[0].path, fmatches[0].path, ed);
								return;
							}
							
							// Multiple matches: look for exact name match first
							const exactMatch = fmatches.find(f => f.name === fname);
							if (exactMatch) {
								await openFileHandle(exactMatch.path, exactMatch.path, ed);
								return;
							}
							
							// Show choice modal
							const optionsHtml = fmatches.map((m, idx) => {
								return `
									<div class="file-match-option" data-idx="${idx}" style="padding: 10px; margin: 6px 0; border-radius: var(--borderRadius); cursor: pointer; background: var(--bg-hover, #2a2a2a); border: 1px solid var(--border-color, #333); transition: all 0.2s;">
										<div style="font-weight: bold; color: var(--theme); font-size: 14px;">${m.name}</div>
										<div style="font-size: 12px; color: var(--text-secondary); margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
											<code>${m.path}</code>
										</div>
									</div>
								`;
							}).join('');

							const container = document.createElement("div");
							container.innerHTML = `
								<h1>Multiple files found matching "${fname}"</h1>
								<div style="max-height: 300px; overflow-y: auto; margin-top: 12px; padding-right: 4px;">
									${optionsHtml}
								</div>
							`;

							const selectModal = new window.modal.constructor();
							selectModal.inner.appendChild(container);
							selectModal.actionBar.empty();
							const cancelBtn = new Button("Cancel");
							cancelBtn.classList.add("cancel");
							cancelBtn.on("click", () => selectModal.hide(null));
							selectModal.actionBar.append(cancelBtn);

							container.querySelectorAll('.file-match-option').forEach(el => {
								el.onclick = () => {
									const idx = parseInt(el.getAttribute('data-idx'));
									selectModal.hide(idx);
								};
							});

							const choice = await selectModal.show();
							if (choice !== null && choice >= 0) {
								await openFileHandle(fmatches[choice].path, fmatches[choice].path, ed);
							}
						};

						await handleFileOpening(filename, matches, editor);
						return;
					}
				}
			}

			symbol = symbol.replace(/[^a-zA-Z0-9_]/g, "");
			if (!symbol) return;

			try {
				let matches = [];

				// 1. Backend symbol search
				const res = await conduitClient.wsSearchSymbols(symbol);
				if (res && res.data) {
					const exactMatches = res.data.filter(s => s.name === symbol);
					matches = exactMatches.length > 0 ? exactMatches : res.data;
				}

				// Helper to scan a session for symbol definitions using Regex
				const scanSessionForSymbol = (session, sym) => {
					const escapedSymbol = sym.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
					const regexes = [
						new RegExp(`(?:const|let|var|function|class|def|func|type|struct|interface)\\s+${escapedSymbol}\\b`),
						new RegExp(`func\\s+\\([^)]+\\)\\s+${escapedSymbol}\\b`),
						new RegExp(`\\b${escapedSymbol}\\s*(?::=|=|=>|:[^=])`)
					];
					
					const lines = session.getDocument().getAllLines();
					for (let i = 0; i < lines.length; i++) {
						const lineText = lines[i];
						const trimmed = lineText.trim();
						if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
							continue;
						}
						if (regexes.some(rx => rx.test(lineText))) {
							return i + 1; // 1-indexed line
						}
					}
					return -1;
				};

				const normalize = (p) => p ? p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\//, '').replace(/\/$/, '') : '';

				const pathsMatch = (p1, p2) => {
					const np1 = normalize(p1);
					const np2 = normalize(p2);
					return np1 === np2 || np1.endsWith('/' + np2) || np2.endsWith('/' + np1);
				};

				const hasMatch = (filePath, line) => {
					return matches.some(m => pathsMatch(m.filePath, filePath) && m.line === line);
				};

				// 2. Local active session search
				const activeTab = editor.tabs?.activeTab;
				const activePath = activeTab?.config?.path;
				if (activeTab && activeTab.config && activeTab.config.session && activePath) {
					const localLine = scanSessionForSymbol(activeTab.config.session, symbol);
					if (localLine > 0 && !hasMatch(activePath, localLine)) {
						matches.unshift({
							name: symbol,
							type: "local variable",
							line: localLine,
							filePath: activePath,
							signature: activeTab.config.session.getLine(localLine - 1).trim()
						});
					}
				}

				// 3. Fallback: Search other open tabs/sessions
				const otherTabs = [
					...(leftTabs?.tabs || []),
					...(rightTabs?.tabs || [])
				].filter(t => t !== activeTab);

				for (const tab of otherTabs) {
					if (tab.config && tab.config.session && tab.config.path) {
						const line = scanSessionForSymbol(tab.config.session, symbol);
						if (line > 0 && !hasMatch(tab.config.path, line)) {
							matches.push({
								name: symbol,
								type: "variable/definition",
								line: line,
								filePath: tab.config.path,
								signature: tab.config.session.getLine(line - 1).trim()
							});
						}
					}
				}

				if (matches.length === 0) {
					window.modal.toast(`Symbol "${symbol}" not found.`);
					return;
				}

				const navigateToSymbol = async (filePath, line) => {
					const curActiveTab = editor.tabs?.activeTab;
					const curActivePath = curActiveTab?.config?.path;
					
					if (curActivePath && pathsMatch(curActivePath, filePath)) {
						editor.gotoLine(line, 0, true);
						editor.focus();
					} else {
						await openFileHandle(filePath, filePath, editor);
						const targetEditor = window.ui.currentEditor || editor;
						targetEditor.gotoLine(line, 0, true);
						targetEditor.focus();
					}
				};

				if (matches.length === 1) {
					await navigateToSymbol(matches[0].filePath, matches[0].line);
				} else {
					// Show custom sub-modal using Cadence Modal
					const optionsHtml = matches.map((m, idx) => {
						const filename = m.filePath.split('/').pop();
						return `
							<div class="symbol-match-option" data-idx="${idx}" style="padding: 10px; margin: 6px 0; border-radius: var(--borderRadius); cursor: pointer; background: var(--bg-hover, #2a2a2a); border: 1px solid var(--border-color, #333); transition: all 0.2s;">
								<div style="font-weight: bold; color: var(--theme); font-size: 14px;">${m.signature || m.name}</div>
								<div style="font-size: 12px; color: var(--text-secondary); margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
									Line ${m.line} in <code>${m.filePath}</code>
								</div>
							</div>
						`;
					}).join('');

					const container = document.createElement("div");
					container.innerHTML = `
						<h1>Multiple definitions found for "${symbol}"</h1>
						<div style="max-height: 300px; overflow-y: auto; margin-top: 12px; padding-right: 4px;">
							${optionsHtml}
						</div>
					`;

					const selectModal = new window.modal.constructor();
					selectModal.inner.appendChild(container);
					selectModal.actionBar.empty();
					const cancelBtn = new Button("Cancel");
					cancelBtn.classList.add("cancel");
					cancelBtn.on("click", () => selectModal.hide(null));
					selectModal.actionBar.append(cancelBtn);

					container.querySelectorAll('.symbol-match-option').forEach(el => {
						el.onclick = () => {
							const idx = parseInt(el.getAttribute('data-idx'));
							selectModal.hide(idx);
						};
					});

					const choice = await selectModal.show();
					if (choice !== null && choice >= 0) {
						await navigateToSymbol(matches[choice].filePath, matches[choice].line);
					}
				}
			} catch (err) {
				console.error("Go to definition failed:", err);
				window.modal.toast("Go to definition lookup error.");
			}
		}
	},
	{
		target: "editor",
		name: "showFileOutline",
		bindKey: { win: "Ctrl+Shift+O", mac: "Command+Shift+O" },
		exec: async (editor) => {
			const activeTab = editor.tabs?.activeTab;
			const path = activeTab?.config?.path;
			if (!path || path === "plan_tasks") return;

			try {
				const res = await conduitClient.wsGetFileSymbols(path);
				if (!res || !res.data || res.data.length === 0) {
					window.modal.toast("No symbols found in current file.");
					return;
				}

				const symbols = res.data;
				
				// Create a quick outline filter picker modal
				const container = document.createElement("div");
				container.style.display = "flex";
				container.style.flexDirection = "column";
				container.style.gap = "10px";
				
				const title = document.createElement("h1");
				title.textContent = `File Outline: ${path.split('/').pop()}`;
				container.appendChild(title);

				const searchInput = new Input();
				searchInput.type = "text";
				searchInput.placeholder = "Type to search symbols...";
				searchInput.style.width = "100%";
				container.appendChild(searchInput);

				const listContainer = document.createElement("div");
				listContainer.style.maxHeight = "300px";
				listContainer.style.overflowY = "auto";
				listContainer.style.marginTop = "8px";
				listContainer.style.display = "flex";
				listContainer.style.flexDirection = "column";
				listContainer.style.gap = "4px";
				container.appendChild(listContainer);

				const renderList = (filter = "") => {
					listContainer.innerHTML = "";
					const filtered = symbols.filter(s => s.name.toLowerCase().includes(filter.toLowerCase()));
					if (filtered.length === 0) {
						listContainer.innerHTML = `<div style="color: var(--text-secondary); padding: 8px;">No matching symbols</div>`;
						return;
					}
					filtered.forEach((sym, idx) => {
						const item = document.createElement("div");
						item.className = "symbol-outline-option";
						item.style.padding = "8px 12px";
						item.style.borderRadius = "var(--borderRadius)";
						item.style.cursor = "pointer";
						item.style.background = idx === 0 ? "var(--theme-dark)" : "var(--bg-hover)";
						if (idx === 0) item.classList.add("active");
						item.style.display = "flex";
						item.style.justifyContent = "space-between";
						item.style.alignItems = "center";
						item.style.transition = "all 0.15s";
						
						item.innerHTML = `
							<span style="font-weight: bold; color: ${idx === 0 ? '#fff' : 'var(--theme)'};">${sym.name}</span>
							<span style="font-size: 11px; opacity: 0.8; color: ${idx === 0 ? '#fff' : 'var(--text-secondary)'};">${sym.type} (Line ${sym.line})</span>
						`;
						item.onclick = () => {
							pickerModal.hide(sym);
						};
						listContainer.appendChild(item);
					});
				};

				let activeIdx = 0;
				const handleNav = (direction) => {
					const items = listContainer.querySelectorAll(".symbol-outline-option");
					if (items.length === 0) return;
					items[activeIdx]?.classList.remove("active");
					items[activeIdx].style.background = "var(--bg-hover)";
					const activeText = items[activeIdx]?.querySelector("span");
					if (activeText) activeText.style.color = "var(--theme)";
					const activeMeta = items[activeIdx]?.querySelector("span:last-child");
					if (activeMeta) activeMeta.style.color = "var(--text-secondary)";

					if (direction === "down") {
						activeIdx = (activeIdx + 1) % items.length;
					} else {
						activeIdx = (activeIdx - 1 + items.length) % items.length;
					}
					items[activeIdx]?.classList.add("active");
					items[activeIdx].style.background = "var(--theme-dark)";
					const newActiveText = items[activeIdx]?.querySelector("span");
					if (newActiveText) newActiveText.style.color = "#fff";
					const newActiveMeta = items[activeIdx]?.querySelector("span:last-child");
					if (newActiveMeta) newActiveMeta.style.color = "#fff";
					items[activeIdx].scrollIntoViewIfNeeded();
				};

				searchInput.addEventListener("input", (e) => {
					activeIdx = 0;
					renderList(e.target.value);
				});

				searchInput.addEventListener("keydown", (e) => {
					if (e.key === "ArrowDown") {
						e.preventDefault();
						handleNav("down");
					} else if (e.key === "ArrowUp") {
						e.preventDefault();
						handleNav("up");
					} else if (e.key === "Enter") {
						e.preventDefault();
						const items = listContainer.querySelectorAll(".symbol-outline-option");
						if (items[activeIdx]) {
							items[activeIdx].click();
						}
					}
				});

				const pickerModal = new window.modal.constructor();
				pickerModal.inner.appendChild(container);
				pickerModal.actionBar.empty();
				const cancelBtn = new Button("Cancel");
				cancelBtn.classList.add("cancel");
				cancelBtn.on("click", () => pickerModal.hide(null));
				pickerModal.actionBar.append(cancelBtn);

				renderList();
				
				const promise = pickerModal.show();
				setTimeout(() => searchInput.focus(), 50);

				const selectedSym = await promise;
				if (selectedSym) {
					editor.gotoLine(selectedSym.line, 0, true);
					editor.focus();
				}
			} catch (err) {
				console.error("Outline picker error:", err);
				window.modal.toast("Failed to load outline.");
			}
		}
	},
]

// add CTRL+[1-9] to switch active tab based on focus context
for (let i = 1; i <= 9; i++) {
	keyBinds.push({
		target: "app",
		name: `jump-to-buffer-${i}`,
		bindKey: { win: `Ctrl+${i}`, mac: `Command+${i}` },
		exec: () => {
			execCommandJumpToBuffer(i)
		}
	});
}

keyBinds.forEach((bind) => {
	window.ui.commands.add(bind)
})

window.ui.execCommand = (c, args) => {
	let target = "editor",
		command = c,
		ext = ""
	if (c.indexOf(":") > -1) {
		let bits = c.split(":")
		;(target = bits[0]), (command = bits[1])
		if (bits.length > 2) {
			ext = bits[2]
		}
	}
	if (target == "editor") {
		currentEditor.focus()
		currentEditor.execCommand(command, ext)
	} else if (target == "editor-ex") {
		currentEditor.execCommand(command, ext)
	} else {
		window.ui.commands.exec(command, ext)
		// leftEdit.execCommand(command, ext)
	}
}

window.addEventListener("beforeinstallprompt", (e) => {
	let deferredPrompt = e
	const showInstallPromotion = () => {
		if (sessionStorage.getItem("install_defer") || localStorage.getItem("install_deny")) return
		ui.installer.later.on("click", () => {
			// make sure we don't ask again before next visit
			sessionStorage.setItem("install_defer", true)
			ui.installer.offscreen()
		})

		ui.installer.confirm.on("click", () => {
			// make sure we don't ask again before next visit
			sessionStorage.setItem("install_defer", true)
			deferredPrompt.prompt()
			ui.installer.offscreen()
		})

		ui.installer.deny.on("click", () => {
			// make sure we don't ask again, period
			localStorage.setItem("install_deny", true)
			ui.installer.offscreen()
		})

		ui.installer.onscreen()
	}
	// Prevent the mini-infobar from appearing on mobile
	e.preventDefault()
	// Stash the event so it can be triggered later.
	// Update UI notify the user they can install the PWA
	if (sessionStorage.getItem("notSupported")) return
	showInstallPromotion()
	// Optionally, send analytics event that PWA install promo was shown.
})

setTimeout(async () => {
	ui.leftHolder.editorElement.classList.remove("loading")
	ui.rightHolder.editorElement.classList.remove("loading")

	window.filesReceiver.addEventListener("message", (e) => {
		if (e.data?.open && window.activeFileReceiver) {
			window.filesReceiver.postMessage("fileAccepted")
			openFileHandle(e.data.open)
		}
	})

	leftEdit.on("focus", () => setCurrentEditor(leftEdit))
	rightEdit.on("focus", () => setCurrentEditor(rightEdit))

	ui.iconTabBar.on("tabs-updated", (e) => {
		saveWorkspace()
		if (e.detail?.tab?._iconId == "developer_board") {
			ui.aiManager.focus()
		}
		if (e.detail?.tab?._iconId == "terminal") {
			window.terminalManager.connect() // call intial connect
			if (ui.isDrawerOpen()) window.terminalManager.fit() // Fit active terminal when its tab is focused
		}
	})

	fileList.on("settings-changed", (event) => {
		if (event.detail.ignorePaths) {
			workspace.ignorePaths = event.detail.ignorePaths
			saveWorkspace()
		}
	})
	// REMOVED: ui.aiManager.panel.addEventListener('new-prompt', (event) => { /* ... */ });
	// This is now handled within ai-manager for activeSession.promptHistory

	ui.aiManager.panel.addEventListener("context-update", async (event) => {
		const { aiSessionsMetadata, activeSessionData, type, isSync } = event.detail

		// 1. Update workspace metadata (lightweight save)
		if (aiSessionsMetadata && !isSync && type !== "session_messages_loaded") {
			workspace.aiSessionsMetadata = aiSessionsMetadata.sessions
			workspace.activeAiSessionId = aiSessionsMetadata.activeSessionId
			clearTimeout(ui.aiManager.saveWorkspaceTimeout)
			const isStructuralChange = type === "session_switched" || type === "session_deleted" || type === "session_closed" || type === "session_renamed";
			ui.aiManager.saveWorkspaceTimeout = setTimeout(saveWorkspace, isStructuralChange ? 50 : 500)
		}

		// 2. Save the full active session data to backend (on demand)
		// Skip types that already perform their own atomic persistence, read-only UI events, or incoming cross-tab sync
		const nonSavingTypes = [
			"tokens_updated",
			"session_switched",
			"session_messages_loaded",
			"session_deleted",
			"session_closed",
			"session_renamed",
			"settings_change_external",
			"settings_change",
			"settings_save_error",
			"settings_save_success",
			"file_mode_changed",
			"ai_connection_switched",
			"summarize_error",
			"edit_prompt"
		];
		const isRunningExternally = ui.aiManager?.sessionsManager?.externalRunningSessions?.has(activeSessionData?.id);
		const shouldSkipSave = isSync || isRunningExternally || nonSavingTypes.includes(type);
		if (activeSessionData && activeSessionData.id && !shouldSkipSave) {
			clearTimeout(ui.aiManager.saveActiveSessionTimeout);
			ui.aiManager.saveActiveSessionTimeout = setTimeout(async () => {
				try {
					await workspaceClient.setSession(activeSessionData.id, activeSessionData);
					console.debug(`AI session "${activeSessionData.name}" (${activeSessionData.id}) saved to backend.`);
				} catch (err) {
					console.warn(`Failed to save AI session "${activeSessionData.name}":`, err);
				}
			}, 100);
		}
	})

	window.addEventListener("setting-changed", (event) => {
		const { settingsName, settings, useWorkspaceSettings } = event.detail
		const providerName = settingsName.replace("Config", "") // e.g., 'ollama' or 'gemini'

		if (useWorkspaceSettings) {
			workspace.aiConfig[providerName] = { ...settings }
			if (app.aiConfig && app.aiConfig[providerName]) delete app.aiConfig[providerName] // Clear global settings for this provider if using workspace specific
			saveWorkspace()
		} else {
			app.aiConfig[providerName] = { ...settings }
			if (workspace.aiConfig && workspace.aiConfig[providerName]) delete workspace.aiConfig[providerName] // Clear workspace settings for this provider if using global
			saveAppConfig()
		}
	})
	ui.sidebar.resizeListener(() => {
		clearTimeout(ui.sidebar.saveTimeout)
		ui.sidebar.saveTimeout = setTimeout(saveWorkspace, 500)
	})

	leftEdit.on("ready", async () => {
		// preload stored file and folder handles
		let stored;
		try {
			stored = await workspaceClient.getAppConfig();
		} catch (e) {
			console.warn("Failed to load app config", e);
		}

		if (stored && stored.port) {
			conduitClient.configure({ port: parseInt(stored.port) });
			if (window.terminalManager) {
				window.terminalManager.setPort(stored.port);
			}
		}

		app.darkmode = stored?.darkmode || "system"
		app.sessionOptions = stored?.sessionOptions || null
		app.rendererOptions = stored?.rendererOptions || null
		app.enableLiveAutocompletion = stored?.enableLiveAutocompletion || null
		app.keyboardHandler = stored?.keyboardHandler || "ace/keyboard/sublime"

		app.systemPromptConfig = stored?.systemPromptConfig || {} // NEW

		// Remote access settings
		app.enableRemoteClient = stored?.enableRemoteClient !== false
		app.allowedOrigins = stored?.allowedOrigins || []
		app.enableSessionSettings = stored?.enableSessionSettings !== false
		app.allowRemotePrompts = stored?.allowRemotePrompts !== false

		// Apply any stored editor settings immediately after loading them.
		execCommandEditorOptions()

		// Register workspace-wide symbol autocomplete
		try {
			const langTools = ace.require("ace/ext/language_tools");
			if (langTools) {
				const workspaceCompleter = {
					getCompletions: async (editor, session, pos, prefix, callback) => {
						if (editor.id === "ai-prompt-editor") {
							return callback(null, []);
						}
						if (!prefix || prefix.length < 2) {
							return callback(null, []);
						}
						try {
							const res = await conduitClient.wsSearchSymbols(prefix);
							if (!res || !res.data) {
								return callback(null, []);
							}
							
							const completions = res.data.map(sym => {
								const filename = sym.filePath.split('/').pop();
								return {
									caption: sym.name,
									value: sym.name,
									meta: `${sym.type} (${filename})`,
									score: sym.name.toLowerCase().startsWith(prefix.toLowerCase()) ? 1000 : 500
								};
							});
							callback(null, completions);
						} catch (e) {
							console.warn("Workspace autocomplete search failed:", e);
							callback(null, []);
						}
					}
				};
				langTools.addCompleter(workspaceCompleter);
			}
		} catch (e) {
			console.warn("Failed to register workspace autocompleter:", e);
		}

		app.workspace = stored?.workspace || "default"
		app.workspaces = stored?.workspaces || [app.workspace]
		app.aiConfig = stored?.aiConfig || {}

		// Standalone terminal window: keep only conduit/port config (done above),
		// skip workspace load, AI config, file list, and sidebar setup.
		if (terminalSync.isStandalone) return

		if (app.workspace) {
			openWorkspace(app.workspace)
		} else {
			updateWorkspaceSelectors()
		}

		execCommandSetDarkMode(app.darkmode)

		saveAppConfig()

		// Automatically restore workspace content once connected
		// (Handled internally in restoreWorkspaceContent to avoid connection race condition)

		// After appConfig is loaded and aiManager is initialized, apply global AI settings
		const currentProvider = ui.aiManager.aiProvider
		if (ui.aiManager.ai) {
			if (app.aiConfig[currentProvider]) {
				ui.aiManager.ai.setOptions(app.aiConfig[currentProvider], null, null, false, "global")
			} else {
				// If no specific config for the current provider, reset to default for that provider
				ui.aiManager.ai.setOptions({}, null, null, false, "global")
			}
		}

		// set supported files in our FileList control
		let regs = []
		for (let n in ace_modes) {
			const mode = ace_modes[n]
			regs.push(mode.extRe)
		}
		ui.fileList.supported = regs

		let all = []

		Promise.all(all).then(() => {
			ui.showSidebar()
		})

		if (workspace.folders.length > 0) {
			ui.showSidebar()
		}
		ui.toggleSidebar()
		ui.currentTabs = ui.leftTabs

		//defaultTab()
		ui.fileList.open = openFileHandle
		fileList.unsupported = openFileHandle
		leftTabs.dropFileHandle = (handle, knownPath) => openFileHandle(handle, knownPath, leftEdit)
		rightTabs.dropFileHandle = (handle, knownPath) => openFileHandle(handle, knownPath, rightEdit)
		leftTabs.defaultTab = () => defaultTab(leftTabs)
		rightTabs.defaultTab = () => {
			console.debug("rightTabs.defaultTab: Creating default tab for right tab bar.")
			return defaultTab(rightTabs)
		}

		const scratchpad = ui.scratchEditor
		scratchpad.on("change", () => {
			workspace.scratchpad = scratchpad.getValue()
			// Debounced save
			clearTimeout(scratchpad.saveTimeout)
			scratchpad.saveTimeout = setTimeout(saveWorkspace, 500)
		})

		leftTabs.onEmpty = () => {
			leftEdit.setSession(ace.createEditSession(""))
			leftEdit.container.style.display = "none"
			leftMedia.style.display = "none"
			window.ui.hideFileModifiedNotice("left") // Hide notice bar when empty
			window.ui.hideAgentEditsNotice("left")
		}

		rightTabs.onEmpty = () => {
			rightEdit.setSession(ace.createEditSession(""))
			rightEdit.container.style.display = "none"
			rightMedia.style.display = "none"
			window.ui.hideFileModifiedNotice("right") // Hide notice bar when empty
			window.ui.hideAgentEditsNotice("right")
			ui.toggleSplitView({ targetState: "closed" })
		}

		if ("launchQueue" in window) {
			launchQueue.setConsumer((params) => {
				if (params.files.length > 0) {
					for (const fileHandle of params.files) {
						openFileHandle(fileHandle)
					}
				}
			})
		}

		// Listen for custom event to insert code snippets from AI panel
		window.addEventListener("insert-snippet", (event) => {
			if (currentEditor) {
				currentEditor.insert(event.detail)
				currentEditor.focus()
			}
		})

		// Flush pending workspace and active session draft before window unloads
		const flushOnUnload = () => {
			if (saveWorkspaceTimeout) {
				clearTimeout(saveWorkspaceTimeout);
				_saveWorkspace().catch(() => {});
			}
			if (window.ui?.aiManager?.sessionsManager?.activeSession && window.ui?.aiManager?.promptEditor) {
				const currentPrompt = window.ui.aiManager.promptEditor.getValue();
				if (currentPrompt !== undefined) {
					const s = window.ui.aiManager.sessionsManager.activeSession;
					s.promptInput = currentPrompt;
					workspaceClient.setSession(s.id, s).catch(() => {});
				}
			}
		};
		window.addEventListener("beforeunload", flushOnUnload);
		window.addEventListener("pagehide", flushOnUnload);
	})
})
