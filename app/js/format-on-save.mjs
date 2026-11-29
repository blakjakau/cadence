// app/js/format-on-save.mjs
//
// Formats agent-written files before they hit disk, gated by a global setting
// with an optional per-session override.
//
//   - JS/TS/JSON/HTML/CSS/SCSS/LESS are formatted client-side with Prettier.
//   - Go files are formatted server-side via /api/format (go/printer == gofmt).
//
// The function is best-effort: any failure (unsupported language, Prettier
// parse error, network error) returns the original content unchanged so a
// formatting hiccup never blocks a successful agent save.
import prettier from "https://unpkg.com/prettier@2.8.8/esm/standalone.mjs"
import parserBabel from "https://unpkg.com/prettier@2.8.8/esm/parser-babel.mjs"
import parserHtml from "https://unpkg.com/prettier@2.8.8/esm/parser-html.mjs"
import parserCss from "https://unpkg.com/prettier@2.8.8/esm/parser-postcss.mjs"
import workspaceClient from "./workspace-client.mjs"

// Maps a lower-cased extension to a Prettier parser + the plugins it needs.
const prettierByExt = {
	".js":   { parser: "babel", plugins: [parserBabel] },
	".mjs":  { parser: "babel", plugins: [parserBabel] },
	".cjs":  { parser: "babel", plugins: [parserBabel] },
	".jsx":  { parser: "babel", plugins: [parserBabel] },
	".ts":   { parser: "babel", plugins: [parserBabel] },
	".json": { parser: "json", plugins: [parserBabel] },
	".html": { parser: "html", plugins: [parserHtml] },
	".htm":  { parser: "html", plugins: [parserHtml] },
	".css":  { parser: "css", plugins: [parserCss] },
	".scss": { parser: "scss", plugins: [parserCss] },
	".less": { parser: "less", plugins: [parserCss] },
}

// Extensions handled by the backend go/printer formatter.
const goExts = new Set([".go"])

function extOf(path) {
	const clean = (path || "").toLowerCase()
	const dot = clean.lastIndexOf(".")
	if (dot < 0) return ""
	return clean.slice(dot)
}

/**
 * Determines whether format-on-save is active for a given file + session.
 * The session override wins when it is an explicit boolean; otherwise the
 * global setting is used.
 * @param {string} path - File path
 * @param {object|null} session - Active session (may carry .formatOnAgentSave)
 * @returns {boolean}
 */
export function shouldFormat(path, session) {
	const aiManager = window.ui?.aiManager
	const global = aiManager?.config?.formatOnAgentSave === true

	let value = global
	if (session && typeof session.formatOnAgentSave === "boolean") {
		value = session.formatOnAgentSave
	}
	return value
}

/**
 * Formats content for a file path, returning the formatted string. Falls back
 * to the original content on any error so a save is never blocked.
 * @param {string} path - File path
 * @param {string} content - Unsaved content
 * @returns {Promise<string>} formatted content (or original on failure)
 */
export async function formatContent(path, content) {
	if (typeof content !== "string" || content.length === 0) return content

	const ext = extOf(path)

	// Go: delegate to the backend go/printer formatter.
	if (goExts.has(ext)) {
		try {
			const res = await workspaceClient.format(path, content)
			if (res && res.ok && typeof res.content === "string") {
				return res.content
			}
		} catch (e) {
			console.warn(`format-on-save: Go format failed for ${path}:`, e)
		}
		return content
	}

	// Prettier-able languages: format client-side.
	const cfg = prettierByExt[ext]
	if (!cfg) return content

	try {
		return await prettier.format(content, {
			parser: cfg.parser,
			plugins: cfg.plugins,
			filepath: path,
		})
	} catch (e) {
		// Prettier parse errors mean the content is not yet valid; do not
		// clobber it. The syntax validator already surfaces the real error.
		console.warn(`format-on-save: Prettier could not format ${path}:`, e.message)
		return content
	}
}

/**
 * Convenience wrapper: applies shouldFormat + formatContent in one call.
 * @param {string} path
 * @param {string} content
 * @param {object|null} session
 * @returns {Promise<string>}
 */
export async function formatOnSave(path, content, session) {
	if (!shouldFormat(path, session)) return content
	return formatContent(path, content)
}

export default { shouldFormat, formatContent, formatOnSave }
