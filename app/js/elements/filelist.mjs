import { ContentFill, Block } from './element.mjs';
import { Icon } from './icon.mjs';
import { FileItem } from './fileitem.mjs';
import { Button } from './button.mjs';
import { SettingsPanel } from './settings-panel.mjs';
import { isFunction, getIconForFileName, setIgnorePaths, getIgnorePaths, isPathIgnored } from './utils.mjs';
import { readAndOrderDirectory, readAndOrderDirectoryRecursive, buildPath } from './utils.mjs';

let tabIndexGroup = 1;

export class FileList extends ContentFill {
	constructor(content) {
		super(content)
		const inner = (this._inner = new Block()) //document.createElement("div")
		const indexing = (this._indexing = new Icon("find_in_page"));
		this._listContainer = new Block();
		this._listContainer.classList.add('file-list-container');

		indexing.setAttribute("title", "indexing files")
		
		indexing.classList.add("indexing")
		inner.classList.add("inner")
		indexing.hide();
		
		this._expandLevels = 0
		this._active = [] // maintain a list of the active files
		this.tabGroup = tabIndexGroup++
		this._contextElement = null
        this._openFolders = new Set(); // New: To store paths of expanded folders
		this.on("contextmenu", (e) => {
			e.preventDefault() && e.stopPropagation()
		})

		this.itemContextMenu = (ev) => {
			ev.preventDefault()
			if ("function" == typeof this._context) {
				this._contextElement = ev.target.closest('ui-file-item')
				this._context(ev)
			}
		}
	}
	connectedCallback() {
		this.append(this._inner)
		this.append(this._indexing)
		this.append(this._listContainer);
		this._listContainer.append(this._inner, this._indexing);

		// this.append(this._progress);
		this._inner.setAttribute("slim", "true")
	}
	
	set ignorePaths(paths) {
		setIgnorePaths(paths);
		// Re-render and re-index if the list of folders is already loaded
		if (this._tree) {
			this.files = this._tree;
		}
	}

	get ignorePaths() {
		return getIgnorePaths();
	}

	set autoExpand(v) {
		if(~isNaN(v)) {
			this._expandLevels = v
		}
	}

	get autoExpand() {
		return this._expandLevels
	}

	set unlock(v) {
		if (!isFunction(v)) throw new Error("unlock must be a function")
		this._unlock = v
	}

	set unsupported(v) {
		if (!isFunction(v)) throw new Error("unsupported must be a function")
		this._unsupported = v
	}

	set open(v) {
		if (!isFunction(v)) throw new Error("open must be a function")
		this._open = v
	}

	get open() {
		return this._open
	}

	set close(v) {
		if (!isFunction(v)) throw new Error("close must be a function")
		this._close = v
	}

	get close() {
		return this._close
	}
	
	set expand(v) {
		if (!isFunction(v)) throw new Error("expand must be a function")
		this._expand = v
	}

	get expand() {
		return this._expand
	}

	set context(v) {
		if (!isFunction(v)) throw new Error("open must be a function")
		this._context = v
	}

	get contextElement() {
		return this._contextElement
	}

	get activeItem() {
		const active = this.querySelector("ui-file-item[active]")
		return active
	}
	toggleSettingsPanel() {
		if (window.ui && window.ui.openWorkspaceSettings) {
			window.ui.openWorkspaceSettings();
		}
	}
	byTitle(title) {
		const find = title.startsWith("/")?title.substring(1):title
		const file = this.querySelector(`ui-file-item[title="${find}"`)
		if (!file) console.warn("No match found for", find)
		return file
	}

	async refreshAll() {
	    const items = this.querySelectorAll("ui-file-item")
	    for(const item of items) {
	        if(item.getAttribute("icon").indexOf("folder") == 0) await item.refresh.click()
	    }
	}

	// Re-read every root node directly (no DOM dependency) and regenerate the index.
	// This is the single source of truth for "refresh all roots".
	async refreshFolders() {
		if (!this._tree) return;
		for (const root of this._tree) {
			if (root.isDir) {
				root.tree = await readAndOrderDirectory(root);
			}
		}
		// Re-render (preserves open folders via this._openFolders) and regenerate the index.
		this.files = this._tree;
	}

	// True when `path` is the workspace root ("." is handled by the caller) or
	// exactly matches a top-level root node in this._tree.
	_isRootPath(path) {
		if (!this._tree) return false;
		for (const root of this._tree) {
			if (path === buildPath(root)) return true;
		}
		return false;
	}

	async refreshFolder(folderHandle) {
		if (!folderHandle) return;
		const path = buildPath(folderHandle);
		// Root-level changes (top-level create/rename/delete arrive as "." or the
		// root path) have no matching DOM item, so refresh all roots instead.
		if (path === "." || this._isRootPath(path)) {
			return this.refreshFolders();
		}
		const folderItem = this.querySelector(`ui-file-item[title="${path}"]`);
		if (folderItem && folderItem.item.isDir) {
			folderItem.setAttribute("loading", "true");
			folderItem.item.tree = await readAndOrderDirectory(folderItem.item);
			if (folderItem.item.open) {
				this._render(folderItem.holder, folderItem.item.tree);
			}
			folderItem.removeAttribute("loading");
			this.generateIndex(this._tree); // Regenerate the index after a refresh.
		}
	}

	set supported(v) {
		let ok = true,
			extensions = [],
			regexes = []
		if (!Array.isArray(v) || v.length < 1) ok = false
		if (ok) {
			v.forEach((r) => {
				if ("string" == typeof r) {
					if (extensions.indexOf(r) === -1) extensions.push(r)
					return
				}
				if (r instanceof RegExp) {
					if (regexes.indexOf(r) === -1) regexes.push(r)
					return
				}
				// anything else is a fail!
				ok = false
			})
		}
		if (!ok) throw new Error("supported requires an Array() of String or RegEx objects")

		this._supported = {
			ext: extensions,
			reg: regexes,
		}
	}
	
	async generateIndex(src) {
        if (this.disableIndexing) return null;
		if(this.indexing == true) {
			this.indexIsStale = true
			return null
		}
		
		setTimeout((self)=>{ self.indexing = false }, 500, [this])
		
		try {
			this.indexing = true
			this.indexIsStale = false
			this._indexing.show()
			
			const tree = await readAndOrderDirectoryRecursive(this._tree)
			
			this._indexing.hide()
			this.indexing = false
			
			// now flatten the tree into a single layer index file!
			const files = []
			const folders = []
			const flatten = (tree)=>{
				for(let item of tree) {
					if(item.isDir) {
						folders.push(item)
						if(item.tree) flatten(item.tree)
					} else {
						files.push(item)
					}
				}
			}
			flatten(tree)
			
			this.index = {
				tree: tree,
				folders: folders,
				files: files,
			}

			// Notify listeners that the file index is ready. The AI history renders on first
			// load before this index is built, so file chips (which require the index) are
			// skipped for those messages. Re-rendering when the index lands applies the chips.
			this.dispatch("file-list-index-ready")

			if(this.indexIsStale) {
				return this.generateIndex(this._tree)
			} else {
				return this.index
			}
		} catch(e) {
			console.warn("unable to generate files index:", e.message)
			this.indexing = false	
			return null
		}
	}

	openPaths() {
		const open = []
		const openNodes = this._inner.querySelectorAll("[open-folder]")
		openNodes.forEach(node=>{
			const path = node.getAttribute("title")
			open.push(path)
		})
		return open
	}

	_render(base, tree, depth=0) {
		// trigger an index generation (if not already done)
		const hideMask = "Zone.Identifier .swo .swp".split(" ");
		this._contextElement = null
		if (base.empty) {
			base.empty()
		}
		
		tree?.forEach((item) => {
		    if (this.hideDotFiles && item.name.startsWith(".")) return;
		    
		    for(const hidden of hideMask) {
		        if(item.name.indexOf(hidden)>-1)
		        return
		    }
		    
			if (item.isDir) {
				let e = new FileItem()
				
				const itemPath = buildPath(item)
				e.icon = "folder"
				e.text = " " + item.name
				e.showRefresh = false
				e.holder = new Block()
				e.holder.setAttribute("slim", "true")
				e.holder.style.paddingLeft = "12px"
				e.setAttribute("tabindex", this.tabGroup)
				e.open = false
				e.item = item
				
				e.setAttribute("title", itemPath)
				e.setAttribute("path", itemPath)
				base.append(e, e.holder)

				e.on("contextmenu", this.itemContextMenu)

				if (isPathIgnored(item.name)) {
					e.icon = 'visibility_off';
					e.classList.add('ignored');
					// No click handler attached, so it is not expandable.
				} else if (item.locked) {
					e.icon = "lock"
					e.on("click", async () => {
						if ("function" == typeof this._unlock) {
							e.setAttribute("loading", "true")
							if (await this._unlock(item)) {
								item.locked = false
								item.tree = await readAndOrderDirectory(item)
								item.open = true
								e.setAttribute("open-folder", "true")
								this._openFolders.add(itemPath);
								this._render(base, tree,depth+1)
								this.generateIndex(this._tree)
							}
							e.removeAttribute("loading")
							if ("function" == typeof this.expand) {
    							this.expand(e.item)
    						}
						} else {
							console.warn(
								"FileTree has no unlock function. Please provide an unlock to grant file access"
							)
						}
					})
				} else { // not locked
					if (this._openFolders.has(itemPath)) {
						e.icon = "folder_open";
						item.open = true;
						e.open = true;
						e.setAttribute("open-folder", "true");
						(async () => {
							if (!item.tree) { e.setAttribute("loading", "true"); item.tree = await readAndOrderDirectory(item); e.removeAttribute("loading"); }
							this._render(e.holder, item.tree, depth + 1);
						})();
					}
					// } else if(depth<this._expandLevels) {
					// 	(async()=>{
					// 		if (!item.tree) { e.setAttribute("loading", "true"); item.tree = await readAndOrderDirectory(item) }
					// 		e.icon = "folder_open"
					// 		e.setAttribute("open-folder", "true")
					// 		this._render(e.holder, item.tree,depth+1)
					// 		if ("function" == typeof this.expand) { this.expand(e.item) }
					// 		e.removeAttribute("loading")
					// 		item.open = true
					// 	})()
					// }

					e.on("click", async (event) => {
						item.open = !item.open
						if (item.open) {
							e.setAttribute("open-folder", "true")
							this._openFolders.add(itemPath); // Add to set when opened
							if (!item.tree) { e.setAttribute("loading", "true"); item.tree = await readAndOrderDirectory(item) }
							e.icon = "folder_open"
							this._render(e.holder, item.tree,depth+1)
							e.removeAttribute("loading")
							if ("function" == typeof this.expand) { this.expand(e.item) }

						} else {
							e.removeAttribute("open-folder")
							this._openFolders.delete(itemPath); // Remove from set when closed
							e.icon = "folder"
							e.showRefresh = false
							e.holder.empty()
						}
					})

					e.refresh.on("click", async (event) => {
						event.stopPropagation()
						e.setAttribute("loading", "true")
						item.tree = await readAndOrderDirectory(item)
						if (item.open) {
							this._render(e.holder, item.tree)
						}
						this.generateIndex(this._tree); // Regenerate the index after a refresh.
						e.removeAttribute("loading")
					})
				}
			} else {
				const e = new FileItem()
				const path = buildPath(item)
				e.setAttribute("tabindex", this.tabGroup)
				e.setAttribute("title", path)
				e.refresh.innerHTML = "radio_button_unchecked"
				e.item = item

				e.on("contextmenu", this.itemContextMenu)

				if (this._active.indexOf(path) > -1) {
					e.showRefresh = true
					e.setAttribute("open", "")
					e.refresh.on("pointerdown", () => {
						console.warn("close file from filelist")
						if ("function" == typeof this.close) {
							this.close(e.item)
						}
					})
				} else {
					e.showRefresh = false
				}

				if (this._current == path) {
					e.setAttribute("active", "")
				}

				let triggerOpen = false
				// first we check for SUPPORTED files...
				if (this._supported && this._supported.ext.length > 0) {
					// check extensions for a match
					if (this._supported.ext.indexOf(item.name.split(".").pop()) !== -1) {
						// this is a supported file
						triggerOpen = true
					}
				}
				if (!triggerOpen && this._supported && this._supported.reg.length > 0) {
					const reg = this._supported.reg
					for (let i = 0, l = reg.length; i < l; i++) {
						if (item.name.match(reg[i]) !== null) {
							triggerOpen = true
							i == l
						}
					}
				}

				if (triggerOpen) {
					e.on("click", async (event) => {
						if ("function" == typeof this._open) {
							e.setAttribute("loading", "true")
							await this._open(item)
							e.removeAttribute("loading")
						} else {
							console.warn("FileList.open() handler hasn't been set")
						}
					})
				} else {
					e.on("click", async (event) => {
						e.setAttribute("loading", "true")
						if ("function" == typeof this._unsupported) {
							await this._unsupported(item)
							e.removeAttribute("loading")
						} else {
							setTimeout(() => {
								e.removeAttribute("loading")
								if (!this._supported) {
									console.warn(
										"No supported files specified, set FileList.supported to enable open callbck"
									)
								} else {
									console.warn(
										"Unsupported file extension. Set FileList.unsupported to add a handler"
									)
								}
							}, 300)
						}
					})
				}
				e.icon = getIconForFileName(item.name);
				e.text = " " + item.name

				base.append(e)
			}
		})
	}

	set active(v) {
		const target = typeof v === 'string' ? v : (v instanceof FileSystemFileHandle ? buildPath(v) : null);
		if (!target) return;
		const selector = `[title="${target}"]`
		const match = this.querySelector(selector)
		const current = this.querySelectorAll("[active]")
		if (current.length > 0) {
			for (let item of current) item.removeAttribute("active")
		}
		if (match) {
			if (this._active.indexOf(target) == -1) {
				this._active.push(target)
			}
			match.setAttribute("active", "")
			match.setAttribute("open", "")
			match.showRefresh = true
		}
		this._current = target
	}
	set inactive(v) {
		const target = typeof v === 'string' ? v : (v instanceof FileSystemFileHandle ? buildPath(v) : null);
		if (!target) return;
		const selector = `[title="${target}"]`
		const match = this.querySelector(selector)
		if (match) {
			match.removeAttribute("open")
			match.showRefresh = false
		}
		const index = this._active.indexOf(target)
		if (index > -1) {
			this._active.splice(index, 1)
		}
	}

	set files(tree) {
		// file handles tree
		this.index = null
		this._tree = tree
		this._render(this._inner, tree)
		this.generateIndex(this._tree)
	}

	get openFolders() {
		return Array.from(this._openFolders);
	}

	set openFolders(paths) {
		this._openFolders.clear();
		if (paths) {
			paths.forEach(path => this._openFolders.add(path));
		}
		if (this._tree) {
			this._render(this._inner, this._tree);
		}
	}
	
	find(match, limit = 50, rootFilter = null) {
		const matches = [];
		if (!this?.index?.files) return [];

		// Optional root scoping. When a non-empty array of root paths is provided,
		// only files located under one of those roots are considered. Comparisons use
		// forward-slash, leading-slash-stripped paths so the (relative) fileList paths
		// line up with the (also relative) root strings. A null/empty rootFilter leaves
		// existing callers (whole-workspace search) completely unchanged.
		const hasRootFilter = Array.isArray(rootFilter) && rootFilter.length > 0;
		const normRoots = hasRootFilter
			? rootFilter
					.map((r) => String(r).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, ""))
					.filter((r) => r.length > 0)
			: [];
		const underRoot = (p) => {
			const np = String(p).replace(/\\/g, "/").replace(/^\/+/, "");
			return normRoots.some((root) => np === root || np.startsWith(root + "/"));
		};

		for (let item of this.index.files) {
			// Scope to the session's effective roots when a root filter is provided.
			if (hasRootFilter && !underRoot(item.path)) continue;
			// The AI often provides a path with the beginning truncated. `endsWith` is a great check for this.
			// We also check for `includes` as a fallback for other partial matches.
			if (item.path.endsWith(match) || item.path.includes(match)) {
				matches.push(item);
			}
		}

		// De-duplicate in case both checks passed for the same item.
		const uniqueMatches = [...new Map(matches.map(item => [item.path, item])).values()];

		// Sort the results to bring the best match to the top.
		uniqueMatches.sort((a, b) => {
			const aEndsWith = a.path.endsWith(match);
			const bEndsWith = b.path.endsWith(match);

			// 1. Prioritize matches where the path ENDS with the search term.
			if (aEndsWith && !bEndsWith) return -1;
			if (!aEndsWith && bEndsWith) return 1;

			// 2. If both (or neither) end with the match, prefer the one with the shorter path.
			if (a.path.length < b.path.length) return -1;
			if (a.path.length > b.path.length) return 1;

			// 3. Alphabetical fallback for paths of the same length.
			return a.name.localeCompare(b.name);
		});

		return uniqueMatches.slice(0, limit);
	}
	
	/**
	 * Resolve a path (or the tail of a path, e.g. "app/js/main.mjs") to the file item(s) in the index.
	 * Accepts backslashes and leading slashes. Returns the single best match when unambiguous,
	 * or the list of candidates when multiple indexed files share the tail. Empty array when not found.
	 */
	getFilesByPath(path, { tailOnly = false } = {}) {
		if (!path || !this?.index?.files) return [];
		const norm = String(path).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
		if (!norm) return [];
		const normFiles = this.index.files.map(f => ({
			file: f,
			path: String(f.path).replace(/\\/g, "/").replace(/^\/+/, ""),
		}));
		// Exact match wins outright.
		const exact = normFiles.filter(f => f.path === norm).map(f => f.file);
		if (exact.length) return exact;
		if (tailOnly) return [];
		// Fall back to tail (suffix) matching: "repo/foo/app/main.mjs" matches "app/main.mjs".
		const suffix = normFiles.filter(f => f.path.endsWith("/" + norm)).map(f => f.file);
		return suffix;
	}
	
	addFileToIndex(filePath) {
		if (!this.index) {
			this.index = { tree: [], folders: [], files: [] };
		}
		if (!this.index.files) {
			this.index.files = [];
		}
		// Normalize path to use forward slashes
		const normalizedPath = filePath.replace(/\\/g, '/');
		
		// If it's already in the files list, do nothing
		if (this.index.files.some(f => f.path === normalizedPath)) {
			return;
		}

		const name = normalizedPath.split('/').pop();
		const parentPath = normalizedPath.substring(0, normalizedPath.lastIndexOf('/')) || '.';
		
		const newItem = {
			name: name,
			path: normalizedPath,
			isDir: false
		};
		
		this.index.files.push(newItem);
		
		// Helper to find parent and insert the newItem
		const findAndInsert = (tree) => {
			if (!tree) return false;
			for (let item of tree) {
				if (item.isDir && item.path === parentPath) {
					if (!item.tree) {
						item.tree = [];
					}
					if (!item.tree.some(f => f.path === normalizedPath)) {
						item.tree.push(newItem);
						item.tree.sort((a, b) => a.name.localeCompare(b.name));
					}
					return true;
				}
				if (item.isDir && item.tree && findAndInsert(item.tree)) {
					return true;
				}
			}
			return false;
		};

		// If parent is the root ('.') or matching a root folder
		if (parentPath === '.' || this._tree.some(f => f.path === parentPath)) {
			let targetTree = this._tree;
			if (parentPath !== '.') {
				const parent = this._tree.find(f => f.path === parentPath);
				if (parent) {
					if (!parent.tree) parent.tree = [];
					targetTree = parent.tree;
				}
			}
			if (!targetTree.some(f => f.path === normalizedPath)) {
				targetTree.push(newItem);
				targetTree.sort((a, b) => a.name.localeCompare(b.name));
			}
		} else {
			findAndInsert(this._tree);
		}
	}
}

customElements.define("ui-file-list", FileList);