// <artifact-preview-panel> — fly-out panel that renders a single artifact
// (code / markdown / html / image / text) plus a history list.
//
// Usage:
//   const panel = document.createElement("artifact-preview-panel");
//   panel.cache = new ArtifactCache();   // optional; defaults to a fresh cache
//   panel.addEventListener("history-select", (e) => {
//       // e.detail = { path, content, type } — caller fetches content if needed
//   });
//   document.body.append(panel);
//   panel.show();
//   panel.render({ path, content, type });  // show one artifact
//
// `type` is one of: "code" | "markdown" | "html" | "image" | "text".
// Code uses highlight.js (window.hljs) when available.
// Markdown uses window.markdownit when available.

import { Button } from "./button.mjs";
import { Icon } from "./icon.mjs";
import { ArtifactCache } from "./artifact-cache.mjs";
import hljs from "../tools/highlightjs.mjs";

// Map a file extension to a render type.
export function detectType(path) {
	const ext = (path.split(".").pop() || "").toLowerCase();
	if (["md", "markdown"].includes(ext)) return "markdown";
	if (["html", "htm"].includes(ext)) return "html";
	if (["png", "jpg", "jpeg", "gif", "svg", "webp", "bmp"].includes(ext)) return "image";
	if (["txt", "log", "json", "yml", "yaml", "xml", "csv", "toml", "ini", "sh", "py", "js", "mjs", "ts", "go", "java", "c", "cpp", "h", "cs", "rb", "php", "css", "scss", "sql", "dockerfile"].includes(ext)) return "code";
	if (path.toLowerCase().endsWith("dockerfile")) return "code";
	return "text";
}

// Map a file extension to a highlight.js language name.
export function detectLanguage(path) {
	const ext = (path.split(".").pop() || "").toLowerCase();
	const map = {
		js: "javascript", mjs: "javascript", cjs: "javascript",
		ts: "typescript", jsx: "javascript", tsx: "typescript",
		go: "go", py: "python", rb: "ruby", php: "php",
		java: "java", c: "c", h: "c", cpp: "cpp", cs: "csharp",
		sh: "bash", bash: "bash", zsh: "bash",
		json: "json", yml: "yaml", yaml: "yaml", xml: "xml",
		css: "css", scss: "scss", html: "xml", htm: "xml",
		sql: "sql", toml: "ini", ini: "ini", csv: "plaintext",
		md: "markdown", txt: "plaintext",
	};
	return map[ext] || "plaintext";
}

class ArtifactPreviewPanel extends HTMLElement {
	constructor() {
		super();
		this._cache = new ArtifactCache();
		this._open = false;
	}

	get cache() { return this._cache; }
	set cache(c) { this._cache = c || new ArtifactCache(); }

	connectedCallback() {
		if (!this._built) { this._build(); this._built = true; }
		this._renderHistory();
	}

	show() { this._open = true; this.classList.add("open"); }
	hide() { this._open = false; this.classList.remove("open"); }

	_build() {
		this.classList.add("artifact-panel");

		const header = document.createElement("div");
		header.className = "ap-header";
		const title = document.createElement("span");
		title.className = "ap-title";
		title.textContent = "Artifact";
		this._pathLabel = document.createElement("span");
		this._pathLabel.className = "ap-path";
		const close = new Button("close");
		close.className = "ap-close";
		close.setIcon("close");
		close.addEventListener("click", () => this.hide());
		header.append(title, this._pathLabel, close);
		this.append(header);

		// View area
		const view = document.createElement("div");
		view.className = "ap-view";
		this._view = view;
		this.append(view);

		// History
		const histWrap = document.createElement("div");
		histWrap.className = "ap-history-wrap";
		const histLabel = document.createElement("div");
		histLabel.className = "ap-history-label";
		histLabel.textContent = "History";
		this._historyList = document.createElement("ul");
		this._historyList.className = "ap-history";
		histWrap.append(histLabel, this._historyList);
		this.append(histWrap);
	}

	// Render a single artifact into the view area.
	render({ path, content, type }) {
		this._pathLabel.textContent = path || "";
		const v = this._view;
		v.innerHTML = "";

		type = type || detectType(path);

		if (type === "image") {
			const img = document.createElement("img");
			img.className = "ap-image";
			img.src = typeof content === "string" && content.startsWith("data:")
				? content
				: `data:image/*;base64,${content}`;
			v.append(img);
		} else if (type === "html") {
			const iframe = document.createElement("iframe");
			iframe.className = "ap-html";
			iframe.sandbox = "allow-scripts";
			iframe.srcdoc = content;
			v.append(iframe);
		} else if (type === "markdown") {
			const div = document.createElement("div");
			div.className = "ap-markdown";
			if (window.markdownit) {
				div.innerHTML = window.markdownit({ html: true, linkify: true }).render(content);
			} else {
				div.textContent = content;
			}
			v.append(div);
		} else {
			// code or text
			const pre = document.createElement("pre");
			pre.className = "ap-code";
			const code = document.createElement("code");
			code.className = "hljs";
			const lang = detectLanguage(path);
			if (hljs) {
				try {
					code.innerHTML = hljs.highlight(content, { language: lang }).value;
					code.dataset.lang = lang;
				} catch (e) {
					code.textContent = content;
				}
			} else {
				code.textContent = content;
			}
			pre.append(code);
			v.append(pre);
		}

		// Add to cache + refresh history.
		this._cache.add({ path, content, type });
		this._renderHistory();
	}

	_renderHistory() {
		const items = this._cache.list();
		const list = this._historyList;
		list.innerHTML = "";
		if (items.length === 0) {
			const li = document.createElement("li");
			li.className = "ap-history-empty";
			li.textContent = "No artifacts yet";
			list.append(li);
			return;
		}
		for (const item of items) {
			const li = document.createElement("li");
			li.className = "ap-history-item";
			li.dataset.path = item.path;
			const icon = new Icon(this._historyIcon(item.type));
			icon.className = "ap-history-icon";
			const name = document.createElement("span");
			name.className = "ap-history-name";
			name.textContent = item.path.split("/").pop() || item.path;
			const del = new Icon("delete");
			del.className = "ap-history-delete";
			del.addEventListener("click", (e) => {
				e.stopPropagation();
				this._cache.remove(item.path);
				this._renderHistory();
			});
			li.append(icon, name, del);
			li.addEventListener("click", () => {
				// Re-render from cache (content is cached).
				this.render({ path: item.path, content: item.content, type: item.type });
			});
			list.append(li);
		}
	}

	_historyIcon(type) {
		switch (type) {
			case "image": return "image";
			case "html": return "code";
			case "markdown": return "description";
			case "code": return "code";
			default: return "insert_drive_file";
		}
	}
}

customElements.define("artifact-preview-panel", ArtifactPreviewPanel);
export { ArtifactPreviewPanel };
export default ArtifactPreviewPanel;
