// ArtifactCache — sessionStorage-backed history of recently previewed files.
// Keeps at most `max` entries (newest first). Each entry:
//   { path, content, type, ts }
// `type` is one of: "code" | "markdown" | "html" | "image" | "text"

const STORAGE_KEY = "cadence_artifact_cache";

export class ArtifactCache {
	constructor(max = 10) {
		this.max = max;
	}

	_load() {
		try {
			const raw = sessionStorage.getItem(STORAGE_KEY);
			return raw ? JSON.parse(raw) : [];
		} catch (e) {
			return [];
		}
	}

	_save(items) {
		try {
			sessionStorage.setItem(STORAGE_KEY, JSON.stringify(items));
		} catch (e) {
			// Quota exceeded — drop oldest until it fits.
			while (items.length > 1) {
				items.pop();
				try {
					sessionStorage.setItem(STORAGE_KEY, JSON.stringify(items));
					return;
				} catch (e2) { /* keep dropping */ }
			}
		}
	}

	// Add an artifact to the front of the cache. Returns the new list.
	add(entry) {
		let items = this._load();
		// De-dup by path (refresh in place).
		items = items.filter(i => i.path !== entry.path);
		items.unshift({ ts: Date.now(), ...entry });
		items = items.slice(0, this.max);
		this._save(items);
		return items;
	}

	// Remove an entry by path. Returns the updated list.
	remove(path) {
		let items = this._load();
		items = items.filter(i => i.path !== path);
		this._save(items);
		return items;
	}

	// Return the current cache (newest first).
	list() {
		return this._load();
	}

	clear() {
		try { sessionStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
		return [];
	}
}

export default ArtifactCache;
