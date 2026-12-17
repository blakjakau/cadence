package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/gorilla/websocket"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// --- Server State ---
var activeConnections int32
var sessionIdCounter int32
var startTime time.Time

// gitIdentity caches the user's global git identity (name + email) resolved on
// first use. Only the GLOBAL layer is exported (repo-local identity, read from
// .git/config inside a mounted workspace, still wins — env vars fill the missing
// global layer).
var (
	gitIdentityOnce  sync.Once
	gitIdentityName  string
	gitIdentityEmail string
)

// resolveGitIdentity returns the user's global git name + email (git config
// --global, falling back to --system per key). Cached for the process lifetime
// (the global layer rarely changes; a restart re-reads it).
func resolveGitIdentity() (name, email string) {
	gitIdentityOnce.Do(func() {
		gitIdentityName = gitConfigValue("user.name")
		gitIdentityEmail = gitConfigValue("user.email")
	})
	return gitIdentityName, gitIdentityEmail
}

// gitConfigValue reads `git config --global <key>`, falling back to `--system`
// (the user's global layer is what the sandbox lacks; the system layer is a
// reasonable last resort). Empty string if unset or git is absent.
func gitConfigValue(key string) string {
	for _, scope := range []string{"--global", "--system"} {
		cmd := exec.Command("git", "config", scope, key)
		if out, err := cmd.Output(); err == nil {
			if v := strings.TrimSpace(string(out)); v != "" {
				return v
			}
		}
	}
	return ""
}

// userBashRCPath returns the user's Cadence shell-config path
// (<home>/.config/cadence/.bashrc), or "" if home is unknown.
func userBashRCPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".config", "cadence", ".bashrc")
}

// ensureUserBashRC creates the user's Cadence shell-config file (blank, with
// its parent dirs) if it does not already exist, so the config panel's
// "Edit .bashrc" button always has a file to open. Existing content is never
// touched. Called once at startup; failures are logged, not fatal.
func ensureUserBashRC() {
	rc := userBashRCPath()
	if rc == "" {
		return
	}
	if _, err := os.Stat(rc); err == nil {
		return // already exists
	}
	if err := os.MkdirAll(filepath.Dir(rc), 0700); err != nil {
		log.Printf("Failed to create directory for %s: %v", rc, err)
		return
	}
	if f, err := os.OpenFile(rc, os.O_CREATE|os.O_WRONLY, 0600); err != nil {
		log.Printf("Failed to create %s: %v", rc, err)
	} else {
		f.Close()
	}
}

// applySandboxHomeEnv injects the user's global git identity (as env vars that
// fill the sandbox's missing global layer) and the user's Cadence .bashrc path
// (ro-bound onto $HOME/.bashrc inside the sandbox so interactive bash
// auto-sources it) into cfg. This is the single choke point for both the
// fresh-shell path (startSandboxedShell) and the attach path (attachToOwner),
// since both consume this cfg's Env + UserBashRC. No-op on non-Linux or when
// nothing is set.
func applySandboxHomeEnv(cfg *SandboxConfig) {
	if cfg == nil {
		return
	}
	if name, email := resolveGitIdentity(); name != "" || email != "" {
		if name != "" {
			cfg.Env = append(cfg.Env, "GIT_AUTHOR_NAME="+name, "GIT_COMMITTER_NAME="+name)
		}
		if email != "" {
			cfg.Env = append(cfg.Env, "GIT_AUTHOR_EMAIL="+email, "GIT_COMMITTER_EMAIL="+email)
		}
	}
	if rc := userBashRCPath(); rc != "" {
		if _, err := os.Stat(rc); err == nil {
			cfg.UserBashRC = rc
		}
	}
}

// A simple struct to handle JSON messages from the client
type wsMessage struct {
	Type     string `json:"type"`
	Content  string `json:"content,omitempty"`  // Used by client for "data"
	Cols     int    `json:"cols,omitempty"`     // Used by client for "resize"
	Rows     int    `json:"rows,omitempty"`     // Used by client for "resize"
	Hostname string `json:"hostname,omitempty"` // Used by server for "terminalInfo"
	Cwd      string `json:"cwd,omitempty"`      // Used by server for "terminalInfo"
	SessionKey string `json:"sessionKey,omitempty"` // stable PTY session key (re-attach / split-to-window)
	Name       string `json:"name,omitempty"`       // user-assigned tab name ("rename" / "terminalInfo")

	// Sandbox fields (server → client, "terminalInfo").
	Sandbox        string   `json:"sandbox,omitempty"`        // "native"|"bwrap"|"off"|"unavailable"|"unsupported"
	SandboxReason  string   `json:"sandboxReason,omitempty"`  // why unavailable (AppArmor, etc.)
	SandboxID      string   `json:"sandboxID,omitempty"`      // shared instance id (sbx-xxxx)
	SandboxOwners  []string `json:"sandboxOwners,omitempty"`  // other owners inside the same instance
	SandboxShared  bool     `json:"sandboxShared,omitempty"`  // true when >1 owner shares the instance
	SandboxRoots   []string `json:"sandboxRoots,omitempty"`   // the instance's rw root layout (for attach)
	SandboxProfile string   `json:"sandboxProfile,omitempty"` // shell profile: cadence_sbx_shell | cadence_sbx_net
}

// Struct for the /up status response
type statusResponse struct {
	Status            string  `json:"status"`
	Version           string  `json:"version"`
	Mode              string  `json:"mode"`
	UptimeSeconds     float64 `json:"uptime_seconds"`
	ActiveConnections int32   `json:"active_connections"`
	IsInstalled       bool    `json:"is_installed"`
}

// Gorilla WebSocket upgrader with origin check
var upgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 1024,
	CheckOrigin: func(r *http.Request) bool {
		origin := r.Header.Get("Origin")
		if isAllowedOrigin(origin) {
			return true
		}
		log.Printf("[SECURITY] Denied connection from invalid origin: %s", origin)
		return false
	},
}

// checkRequestAuthorization checks the origin or API key for a request.
// It returns true if the request is authorized, false otherwise.
func checkRequestAuthorization(r *http.Request) bool {
	origin := r.Header.Get("Origin")

	if debugLogging {
		log.Printf("[DEBUG] Auth check: method=%s, path=%s, origin='%s'", r.Method, r.URL.Path, origin)
	}

	if origin != "" {
		// If an Origin header is present, enforce CORS based on allowedOrigins.
		if isAllowedOrigin(origin) {
			return true
		}
		log.Printf("[SECURITY] Denied: Invalid Origin '%s' from %s", origin, r.RemoteAddr)
		return false
	}

	// If no Origin header, check if it's a loopback address.
	// We split RemoteAddr to get just the IP, ignoring the port.
	remoteIP := r.RemoteAddr
	if colon := strings.LastIndex(remoteIP, ":"); colon != -1 {
		remoteIP = remoteIP[:colon]
	}
	if remoteIP == "127.0.0.1" || remoteIP == "[::1]" { // Check for IPv4 and IPv6 loopback
		return true // Allow loopback without Origin or API key
	}

	// For top-level navigations (no Origin header), accept if the Host header
	// matches an allowed origin's host. This allows remote clients to load
	// pages directly via a domain (e.g. https://cadence.jakbox.dev/remote).
	host := r.Host
	if host != "" {
		for _, pattern := range allowedOrigins {
			// For a top-level navigation we only have the Host header, so we
			// compare against the pattern's host portion (ignoring its scheme).
			_, pHost := splitOrigin(pattern)
			if strings.HasPrefix(pHost, "*") {
				// Wildcard subdomain: "*.jakbox.dev" matches host "jakbox.dev" or any subdomain.
				suffix := strings.TrimPrefix(pHost, "*")
				if host == strings.TrimPrefix(suffix, ".") || strings.HasSuffix(host, suffix) {
					return true
				}
			} else if host == pHost {
				return true
			}
		}
	}

	// No Origin header: check for required API key.
	if requiredAPIKey != "" {
		providedKey := r.Header.Get("X-Cadence-Key") // Check header first
		if providedKey == "" {
			providedKey = r.URL.Query().Get("key") // Then check query parameter
		}

		if providedKey == "" {
			log.Printf("[SECURITY] Denied: Missing API key for no-origin request from %s", r.RemoteAddr)
			return false
		}
		if providedKey != requiredAPIKey {
			log.Printf("[SECURITY] Denied: Invalid API key from %s", r.RemoteAddr)
			return false
		}
		if debugLogging {
			log.Printf("[DEBUG] Authorized: API key matched for no-origin request from %s", r.RemoteAddr)
		}
		return true
	}

	// If we reach here: no Origin header, AND no API key is required/configured.
	// Deny by default in this scenario to prevent unintended access.
	if debugLogging {
		log.Printf("[DEBUG] Denied: No Origin and no API key configured/provided for %s", r.RemoteAddr)
	}
	return false
}

// isAllowedRemoteOrigin reports whether the given origin is permitted by
// remoteAllowedOrigins (the workspace-configured list for /remote access).
func isAllowedRemoteOrigin(origin string) bool {
	if origin == "" {
		return false
	}
	originScheme, originHost := splitOrigin(origin)
	for _, pattern := range remoteAllowedOrigins {
		var pScheme, pHost string
		if strings.Contains(pattern, "://") {
			pScheme, pHost = splitOrigin(pattern)
		} else {
			pHost = pattern
		}
		if pScheme != "" && pScheme != originScheme {
			continue
		}
		if strings.HasPrefix(pHost, "*") {
			suffix := strings.TrimPrefix(pHost, "*")
			if originHost == strings.TrimPrefix(suffix, ".") || strings.HasSuffix(originHost, suffix) {
				return true
			}
		} else if originHost == pHost {
			return true
		}
	}
	return false
}

// checkRemoteRequestAuthorization is like checkRequestAuthorization but uses
// remoteAllowedOrigins (workspace-configured) instead of the global allowedOrigins.
// It is used only by the /remote endpoint.
// If EnableRemoteClient is true but no custom origins are configured, access is
// unrestricted (the user enabled remote access without specifying a restriction).
func checkRemoteRequestAuthorization(r *http.Request) bool {
	// Enabled with no origin restriction → allow all.
	if appConfig.EnableRemoteClient && len(appConfig.AllowedOrigins) == 0 {
		return true
	}

	// For page navigations (GET with no Origin header), allow if remote is enabled.
	// The real security enforcement is at the WebSocket level where Origin is always present.
	origin := r.Header.Get("Origin")
	if origin == "" && r.Method == http.MethodGet {
		if appConfig.EnableRemoteClient {
			return true
		}
		return false
	}

	if debugLogging {
		log.Printf("[DEBUG] Remote auth check: method=%s, path=%s, origin='%s'", r.Method, r.URL.Path, origin)
	}

	if origin != "" {
		if isAllowedRemoteOrigin(origin) {
			return true
		}
		log.Printf("[SECURITY] Remote denied: Invalid Origin '%s' from %s", origin, r.RemoteAddr)
		return false
	}

	// If no Origin header and not a GET (e.g. API calls), check if it's a loopback address.
	remoteIP := r.RemoteAddr
	if colon := strings.LastIndex(remoteIP, ":"); colon != -1 {
		remoteIP = remoteIP[:colon]
	}
	if remoteIP == "127.0.0.1" || remoteIP == "[::1]" {
		return true
	}

	// No Origin header: check for required API key.
	if requiredAPIKey != "" {
		providedKey := r.Header.Get("X-Cadence-Key")
		if providedKey == "" {
			providedKey = r.URL.Query().Get("key")
		}
		if providedKey == requiredAPIKey {
			return true
		}
	}

	log.Printf("[DEBUG] Remote denied: No Origin and no API key configured/provided for %s", r.RemoteAddr)
	return false
}

// writePump pumps messages from this subscriber's output channel to the
// websocket connection. The channel is closed by the registry when the PTY
// exits or is reaped, which ends the pump (and closes the WS).
func writePump(ws *websocket.Conn, ch chan []byte, sessionID int32) {
	defer ws.Close()
	for data := range ch {
		// Use BinaryMessage to safely transmit raw PTY output, which may contain
		// non-UTF-8 bytes (e.g. from vim, specialized escape sequences, etc).
		// TextMessage requires strictly valid UTF-8, which the browser enforces,
		// causing connection drops on invalid sequences.
		if err := ws.WriteMessage(websocket.BinaryMessage, data); err != nil {
			// The WS is gone; the reader loop (readPump) will detect the close and
			// detach this subscriber.
			return
		}
	}
}

// readPump pumps messages from the websocket connection to the PTY session.
// It is the per-subscriber input pump: raw keystrokes and JSON control messages
// (resize/data) are forwarded to the shared ptySession. It does NOT kill the
// PTY on close — the registry's idle reaper owns teardown.
func readPump(ws *websocket.Conn, sess *ptySession, sessionID int32) {
	defer ws.Close()

	for {
		messageType, p, err := ws.ReadMessage()
		if err != nil {
			if !websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("WS read error for session #%d: %v", sessionID, err)
			}
			break
		}

		if messageType == websocket.TextMessage || messageType == websocket.BinaryMessage {
			// Try parsing as JSON control message first
			var msg wsMessage
			if err := json.Unmarshal(p, &msg); err == nil && msg.Type != "" {
			switch msg.Type {
			case "resize":
				if sess.resize != nil {
					sess.resize(msg.Cols, msg.Rows)
				}
			case "data":
				sess.ptmx.Write([]byte(msg.Content))
			case "close":
				// Explicit close request from the client (tab closed manually).
				// If this is the last subscriber, the PTY is killed immediately
				// instead of waiting for the idle timeout.
				atomic.StoreInt32(&sess.forceClose, 1)
			case "rename":
				// User renamed the terminal tab; persist the name on the session
				// so late joiners (re-attach, split-to-window) see it.
				sess.mu.Lock()
				sess.info.Name = msg.Content
				sess.mu.Unlock()
			case "cwd":
				// Shell reported a directory change (OSC 9;9); update the
				// registry so other windows and /api/pty-sessions see the live path.
				// Content is "hostname|path" or just "path" (backward compat).
				raw := msg.Content
				pipeIdx := strings.Index(raw, "|")
				if pipeIdx > 0 {
					sess.mu.Lock()
					sess.info.Hostname = raw[:pipeIdx]
					sess.info.Cwd = raw[pipeIdx+1:]
					sess.mu.Unlock()
				} else {
					sess.mu.Lock()
					sess.info.Cwd = raw
					sess.mu.Unlock()
				}
			}
				continue
			}

			// Direct raw stream data sent from terminal clients or agent tools
			sess.ptmx.Write(p)
		}
	}
}

// terminalServer handles websocket requests from the peer.
func terminalServer(w http.ResponseWriter, r *http.Request) {
	// Override the upgrader's CheckOrigin to use our shared authorization logic.
	// This ensures consistency between /terminal and /files WS origins.
	upgrader.CheckOrigin = func(req *http.Request) bool {
		return checkRequestAuthorization(req)
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("ERROR: Failed to upgrade connection: %v", err)
		return
	}
	defer ws.Close()

	atomic.AddInt32(&activeConnections, 1)
	sessionID := atomic.AddInt32(&sessionIdCounter, 1)
	defer atomic.AddInt32(&activeConnections, -1)

	// Get settings from query parameters
	query := r.URL.Query()
	customDir := query.Get("dir")
	customPrompt := query.Get("prompt")

	shell := "bash"
	if os.Getenv("OS") == "Windows_NT" {
		shell = "powershell.exe"
	}

	// Determine starting directory
	startDir := customDir
	homeDir, homeErr := os.UserHomeDir()

	if startDir == "" {
		if homeErr != nil {
			log.Printf("ERROR: Could not get user home directory: %v, using current directory.", homeErr)
			startDir = "."
		} else {
			startDir = homeDir
		}
	} else {
		// 1. Expand leading ~/
		if strings.HasPrefix(startDir, "~/") && homeErr == nil {
			startDir = filepath.Join(homeDir, startDir[2:])
		} else if homeErr == nil {
			// 2. If startDir doesn't exist as an absolute path, test if it is relative to homeDir
			// (handles cases where frontend passes paths like "/repo/..." or "repo/..." meant relative to home)
			if _, err := os.Stat(startDir); os.IsNotExist(err) {
				cleanRel := strings.TrimPrefix(startDir, "/")
				candidate := filepath.Join(homeDir, cleanRel)
				if _, cErr := os.Stat(candidate); cErr == nil {
					startDir = candidate
				}
			}
		}
		if absPath, err := filepath.Abs(startDir); err == nil {
			startDir = absPath
		}
	}

	// Check if startDir exists, fallback to home if not
	if _, err := os.Stat(startDir); os.IsNotExist(err) {
		log.Printf("WARNING: Directory %s does not exist, falling back to home.", startDir)
		if homeErr == nil {
			startDir = homeDir
		}
	}

	// --- Sandbox wiring (Linux-only; no-op elsewhere) ---
	// Query params:
	//   sandbox=1            → run this shell inside a sandbox (agent run_command)
	//   sandbox=attach       → join the sandbox of another owner (user terminal)
	//   roots=<a,b,c>        → rw roots (securePath-validated server-side)
	//   session=<id>         → owner label (agent) / attach target owner (user)
	//   sandbox_ro=<paths>   → extra ro passthroughs
	//   sandbox_pid/net/uts/ipc=1 → namespace flags
	sandboxParam := query.Get("sandbox")
	agentSession := query.Get("session")
	ownerLabel := ""
	if agentSession != "" {
		ownerLabel = "session:" + agentSession
	}

	// Explicit owner release: the frontend sends `sandbox_release=1&session=<id>`
	// when an agent session is destroyed, so its sticky sandbox owner is dropped
	// and the instance reaps if it was the last owner. This is a no-op handshake
	// (no shell is started); the client disconnects immediately.
	if query.Get("sandbox_release") == "1" && ownerLabel != "" {
		releaseOwner(ownerLabel)
		log.Printf("session #%d: released sandbox owner %q", sessionID, ownerLabel)
		return
	}

	// Validate roots server-side (never trust the query param). `sandbox_roots`
	// is the explicit root set (used by the user terminal to exactly match an
	// agent session's layout so it joins the SAME instance); `roots` is a
	// convenience alias.
	var sandboxRoots []string
	rootsParam := query.Get("sandbox_roots")
	if rootsParam == "" {
		rootsParam = query.Get("roots")
	}
	if rootsParam != "" {
		for _, r := range strings.Split(rootsParam, ",") {
			r = strings.TrimSpace(r)
			if r == "" {
				continue
			}
			if abs, err := securePath(r); err == nil {
				sandboxRoots = append(sandboxRoots, abs)
			} else {
				log.Printf("session #%d: rejecting sandbox root %q: %v", sessionID, r, err)
			}
		}
	}

	var sbxHandle *SandboxHandle
	var sbxStatus, sbxReason string
	if sandboxParam == "1" || sandboxParam == "attach" {
		if !sandboxSupported() {
			// Non-Linux: the sandbox feature is unavailable by design.
			sbxStatus = "unsupported"
			sbxReason = "sandboxing is Linux-only"
		} else {
			if len(sandboxRoots) == 0 {
				// Fall back to the start dir as the single root.
				if abs, err := securePath(startDir); err == nil {
					sandboxRoots = []string{abs}
				}
			}
			if len(sandboxRoots) == 0 {
				sbxStatus = "unavailable"
				sbxReason = "no valid roots"
			} else {
				cfg := &SandboxConfig{
					Roots: sandboxRoots,
					Cwd:   startDir,
					Flags: SandboxFlags{
						PID: query.Get("sandbox_pid") == "1",
						NET: query.Get("sandbox_net") == "1",
						UTS: true,
						IPC: true,
					},
				}
				if roParam := query.Get("sandbox_ro"); roParam != "" {
					for _, r := range strings.Split(roParam, ",") {
						r = strings.TrimSpace(r)
						if r != "" {
							cfg.ReadOnlyRoots = append(cfg.ReadOnlyRoots, r)
						}
					}
				}
				// Inject the user's global git identity (env) + Cadence .bashrc
				// (ro-bound onto $HOME/.bashrc) so the in-ns shell behaves like a
				// real home. Covers BOTH the fresh-shell and attach paths below.
				applySandboxHomeEnv(cfg)

				if sandboxParam == "attach" {
					// Join the target owner's instance and spawn THIS shell inside
					// the same namespace — the user sees exactly the agent's
					// workspace (same file view, same in-ns processes). This tab's
					// label is added as a co-owner (shared badge).
					myLabel := "terminal:" + query.Get("tab")
					if myLabel == "terminal:" {
						myLabel = "terminal:" + fmt.Sprintf("%d", sessionID)
					}
					sbxHandle = attachToOwner(cfg, ownerLabel, myLabel)
					if sbxHandle != nil {
						sbxStatus = sbxHandle.Method
					} else {
						sbxStatus = "unavailable"
						sbxReason = "attach failed"
					}
				} else {
					// Sandboxed shell: spawn an in-ns shell attached to a fresh pty.
					label := ownerLabel
					if label == "" {
						label = "terminal:" + fmt.Sprintf("%d", sessionID)
					}
					h, err := startSandboxedShell(cfg, label)
					if err != nil {
						var unavail *ErrSandboxUnavailable
						if errors.As(err, &unavail) {
							sbxReason = unavail.Reason
						} else {
							sbxReason = err.Error()
						}
						log.Printf("session #%d: sandbox failed, falling back unsandboxed: %v", sessionID, err)
					} else {
						sbxHandle = h
						sbxStatus = h.Method
					}
				}
				if sbxStatus == "" {
					sbxStatus = "unavailable"
				}
			}
		}
	}
	if sbxStatus == "" {
		sbxStatus = "off"
	}

	// Determine the sandbox owner label for this connection and whether it is
	// sticky. A `session:<id>` owner (agent) is STICKY: run_command opens a fresh
	// WS per command, so the owner must survive each WS close and persist for the
	// session's lifetime (released only via an explicit `sandbox_release=1`). A
	// `terminal:<tab>` owner (user terminal) is TRANSIENT: released when the tab's
	// WS closes. On the `attach` path the co-owner added is the transient terminal
	// label, so only that is released on close (the target agent owner stays).
	sandboxOwner := ""
	sandboxOwnerSticky := false
	if sbxHandle != nil {
		sandboxOwnerSticky = ownerLabel != "" // agent session owner
		sandboxOwner = ownerLabel
		if sandboxParam == "attach" {
			sandboxOwner = "terminal:" + query.Get("tab")
			if sandboxOwner == "terminal:" {
				sandboxOwner = "terminal:" + fmt.Sprintf("%d", sessionID)
			}
		}
	}

	// Build the terminal info message (shared between create and attach paths).
	timestamp := time.Now().UTC().Format(time.RFC3339)

	// Get hostname
	hostname, err := os.Hostname()
	if err != nil {
		log.Printf("Error getting hostname: %v", err)
		hostname = "unknown"
	}

	// The initial working directory of the PTY process (which was set to startDir)
	initialCwd := startDir

	infoMsg := wsMessage{
		Type:          "terminalInfo",
		Hostname:      hostname,
		Cwd:           initialCwd,
		Sandbox:       sbxStatus,
		SandboxReason: sbxReason,
	}
	if sbxHandle != nil {
		infoMsg.SandboxID = sbxHandle.ID
		infoMsg.SandboxOwners = sbxHandle.Owners
		infoMsg.SandboxShared = sbxHandle.Shared
		infoMsg.SandboxRoots = sbxHandle.Roots
		infoMsg.SandboxProfile = sbxHandle.ShellProfile
	}

	// --- Create-or-attach the PTY session via the registry ---
	// The PTY lifecycle is now owned by the global registry, NOT this WS. A
	// connection that sends `attach=<key>` joins an existing session (fan-out);
	// otherwise a fresh session is created. When the last subscriber detaches,
	// an idle timer reaps the PTY (so a lone connection behaves as before).
	attachKey := query.Get("attach")
	var sess *ptySession
	var sub chan []byte
	var scrollback []byte
	if attachKey != "" {
		sess = ptyRegistry.attach(attachKey)
		if sess == nil {
			log.Printf("session #%d: attach to unknown key %q failed", sessionID, attachKey)
			ws.WriteJSON(wsMessage{Type: "error", Content: "attach failed: unknown session"})
			return
		}
		sub, scrollback = sess.attach()
		infoMsg = sess.info // authoritative info from the owning session
	} else {
		var ptmx io.ReadWriteCloser
		var ptyCmd *ptyProcess
		var resizeFunc func(cols, rows int)
		if sbxHandle != nil && sbxHandle.Master != nil {
			// Sandboxed: the handle carries the pty master + in-ns process.
			ptmx = sbxHandle.Master
			ptyCmd = &ptyProcess{Pid: sbxHandle.Pid, Kill: sbxHandle.Kill}
			resizeFunc = sbxHandle.Resize
		} else {
			var startErr error
			ptmx, ptyCmd, resizeFunc, startErr = startPty(shell, startDir, customPrompt, nil)
			if startErr != nil {
				log.Printf("ERROR: Failed to start PTY for session #%d: %v", sessionID, startErr)
				return
			}
		}
		sess = ptyRegistry.create(&ptySpec{
			ptmx:        ptmx,
			ptyCmd:      ptyCmd,
			resize:      resizeFunc,
			sbx:         sbxHandle,
			owner:       sandboxOwner,
			ownerSticky: sandboxOwnerSticky,
			info:        infoMsg,
		})
		sub, scrollback = sess.attach()
	}
	infoMsg.SessionKey = sess.key
	ws.WriteJSON(infoMsg) // best-effort initial info (carries SessionKey for persistence)
	if scrollback != nil {
		// Late joiner: send the recent output tail so the UI can render it
		// WITHOUT clearing (the client skips term.reset() when attached).
		// Sent as a BinaryMessage (like live output) so raw/non-UTF-8 bytes
		// survive intact; the client's binary handler renders it verbatim.
		ws.WriteMessage(websocket.BinaryMessage, scrollback)
	}

	pid := -1 // Default to -1 if process info is not available (e.g., on Windows)
	if sess.ptyCmd != nil {
		pid = sess.ptyCmd.Pid
	}
	log.Printf("[%s] Client #%d (PID: %d, sandbox: %s, key: %s) connected (active: %d)", timestamp, sessionID, pid, infoMsg.Sandbox, sess.key, activeConnections)
	defer log.Printf("[%s] Client #%d (PID: %d, key: %s) disconnected (active: %d)", time.Now().UTC().Format(time.RFC3339), sessionID, pid, sess.key, activeConnections)

	// `sub` is this connection's fan-out channel (created above). When the
	// shell exits, the reader tears the session down and closes all subscriber
	// channels; the write pump then observes EOF and closes this WS.
	go writePump(ws, sub, sessionID)
	readPump(ws, sess, sessionID)
	// Detach on close (NOT kill). The registry's idle timer reaps the PTY once
	// no subscribers remain. Transient (terminal) sandbox owners are released
	// by the reaper; sticky (agent) owners are released via `sandbox_release=1`.
	sess.detach(sub)
}

// upcheckHandler provides a simple health check endpoint.
func upcheckHandler(w http.ResponseWriter, r *http.Request) {
	uptime := time.Since(startTime).Seconds()
	connections := atomic.LoadInt32(&activeConnections)

	resp := statusResponse{
		Status:            "running",
		Version:           version,
		Mode:              RendererMode,
		UptimeSeconds:     uptime,
		ActiveConnections: connections,
		IsInstalled:       checkIfInstalled(),
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(resp)
}

// ptySessionsHandler lists every live PTY session in the registry. Used by the
// terminal empty-state UI so a window with zero tabs can still show (and
// re-attach to) sessions owned by other windows.
func ptySessionsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(ptyRegistry.list())
}
