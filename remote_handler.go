package main

import (
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// remoteDisabledPage is served when remote access is disabled in workspace settings.
const remoteDisabledPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Cadence &mdash; Remote Access Disabled</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0c1420;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#e0f2fe}
.container{text-align:center;padding:2rem;max-width:420px}
.icon{width:128px;height:128px;margin:0 auto 1.5rem;opacity:0.5}
h1{font-size:1.25rem;font-weight:600;margin-bottom:0.75rem;color:#7dd3fc}
p{font-size:0.95rem;line-height:1.6;color:#94a3b8}
</style>
</head>
<body>
<div class="container">
<svg class="icon" viewBox="50 50 175 150" xmlns="http://www.w3.org/2000/svg">
<defs>
<linearGradient id="bf" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#38bdf8" stop-opacity="0.32"/><stop offset="50%" stop-color="#0284c7" stop-opacity="0.18"/><stop offset="100%" stop-color="#6366f1" stop-opacity="0.28"/></linearGradient>
<linearGradient id="bs" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#7dd3fc"/><stop offset="50%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#818cf8"/></linearGradient>
<radialGradient id="cr" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#ffffff" stop-opacity="0"/><stop offset="48%" stop-color="#38bdf8" stop-opacity="0.2"/><stop offset="72%" stop-color="#e0f2fe" stop-opacity="0.95"/><stop offset="86%" stop-color="#0284c7" stop-opacity="0.7"/><stop offset="100%" stop-color="#0369a1" stop-opacity="0"/></radialGradient>
</defs>
<g fill="none" stroke="#38bdf8" stroke-opacity="0.22"><circle cx="128" cy="128" r="64" stroke-width="0.75"/><circle cx="128" cy="128" r="56" stroke-width="1" stroke-dasharray="18 8 4 8"/><circle cx="128" cy="128" r="48" stroke-width="1.5" stroke-dasharray="2 4" stroke-opacity="0.4"/><circle cx="128" cy="128" r="41" stroke-width="0.75" stroke-opacity="0.35"/></g>
<g><circle cx="128" cy="128" r="32" fill="url(#cr)"/><circle cx="128" cy="128" r="24" fill="none" stroke="#e0f2fe" stroke-width="2.5" stroke-opacity="0.9"/><circle cx="128" cy="128" r="14" fill="none" stroke="#7dd3fc" stroke-width="1.25" stroke-dasharray="28 16" stroke-opacity="0.85"/><circle cx="128" cy="128" r="8" fill="#0c1420" stroke="#38bdf8" stroke-width="1" stroke-opacity="0.6"/></g>
<g><path d="M 88 74 L 106 74 L 68 128 L 106 182 L 88 182 L 46 128 Z" fill="url(#bf)" stroke="url(#bs)" stroke-width="2" stroke-linejoin="round"/></g>
<g><path d="M 168 74 L 150 74 L 188 128 L 150 182 L 168 182 L 210 128 Z" fill="url(#bf)" stroke="url(#bs)" stroke-width="2" stroke-linejoin="round"/></g>
</svg>
<h1>Remote Access Disabled</h1>
<p>The remote client endpoint is currently disabled for this workspace. Contact the workspace owner to re-enable remote access.</p>
</div>
</body>
</html>`

// remoteClientPageHandler serves the standalone remote client page.
// In serve mode (--serve app/) it serves the live file from the serve
// directory so edits are reflected without a rebuild; otherwise it falls
// back to the embedded snapshot.
func remoteClientPageHandler(w http.ResponseWriter, r *http.Request) {
	if !appConfig.EnableRemoteClient {
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(http.StatusServiceUnavailable)
		w.Write([]byte(remoteDisabledPage))
		return
	}

	if !checkRemoteRequestAuthorization(r) {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	var data []byte
	var err error
	if serveFlag != "" {
		data, err = os.ReadFile(filepath.Join(serveFlag, "remote.html"))
	} else {
		data, err = appEmbedFS.ReadFile("app/remote.html")
	}
	if err != nil {
		http.Error(w, "Remote client page not found", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "text/html")
	w.Write(data)
}

// --- Remote Relay Types ---

// remoteClientConn is a remote browser client (machine B) connected to the relay.
type remoteClientConn struct {
	conn       *websocket.Conn
	instanceId string
	mu         sync.Mutex // protects WriteJSON

	// --- Per-client stream throttling (queue / replace / flush) ---
	// stream updates are cumulative snapshots, so we only ever need to buffer
	// the latest one. The client sets a rate (updates/sec); 0 = realtime.
	throttleMu sync.Mutex  // protects rate, pending, flushTimer
	rate       int         // updates/sec; 0 = realtime (default 4)
	pending    interface{} // latest un-flushed stream_update (replaced on write)
	flushTimer *time.Timer // scheduled flush; nil when idle
}

// remotePrimaryConn is a Cadence primary window (machine A) connected to the relay.
type remotePrimaryConn struct {
	conn       *websocket.Conn
	instanceId string
	mu         sync.Mutex // protects WriteJSON
}

// remoteRelay tracks all connected remote clients and primaries.
type remoteRelay struct {
	mu        sync.RWMutex
	clients   map[string]*remoteClientConn  // instanceId -> conn
	primaries map[string]*remotePrimaryConn // instanceId -> conn
}

var remoteRelayInstance = &remoteRelay{
	clients:   make(map[string]*remoteClientConn),
	primaries: make(map[string]*remotePrimaryConn),
}

// remoteServer handles the /ws/remote WebSocket endpoint.
// Clients connect with a JSON "connect" message specifying their role.
func remoteServer(w http.ResponseWriter, r *http.Request) {
	upgrader.CheckOrigin = func(req *http.Request) bool {
		return checkRemoteRequestAuthorization(req)
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("[REMOTE] Failed to upgrade connection: %v", err)
		return
	}
	defer ws.Close()

	// Read the initial connect message
	var connectMsg struct {
		Type       string `json:"type"`
		Role       string `json:"role"`
		InstanceId string `json:"instanceId"`
	}
	if err := ws.ReadJSON(&connectMsg); err != nil || connectMsg.Type != "connect" {
		log.Printf("[REMOTE] Invalid connect message from %s: %v", r.RemoteAddr, err)
		return
	}

	if connectMsg.Role != "client" && connectMsg.Role != "primary" {
		log.Printf("[REMOTE] Invalid role '%s' from %s", connectMsg.Role, r.RemoteAddr)
		return
	}

	// Block new client connections when remote access is disabled.
	// Primary connections are still allowed so the relay can send a
	// disable notice to existing clients.
	if !appConfig.EnableRemoteClient && connectMsg.Role == "client" {
		sendRemoteJSON(ws, map[string]interface{}{
			"type":    "remote_disabled",
			"message": "Remote access has been disabled by the workspace owner.",
		})
		ws.Close()
		return
	}

	log.Printf("[REMOTE] Connected role=%s instance=%s from %s", connectMsg.Role, connectMsg.InstanceId, r.RemoteAddr)

	switch connectMsg.Role {
	case "client":
		handleRemoteClient(ws, connectMsg.InstanceId)
	case "primary":
		handleRemotePrimary(ws, connectMsg.InstanceId)
	}
}

// handleRemoteClient manages the read loop for a remote client connection.
func handleRemoteClient(ws *websocket.Conn, instanceId string) {
	// Default throttle is 4 updates/sec (250ms) — feels realtime without the
	// transport/render cost of true realtime on mobile. The client can change
	// this anytime via the "set_rate" command.
	rc := &remoteClientConn{conn: ws, instanceId: instanceId, rate: 4}

	// Register
	remoteRelayInstance.mu.Lock()
	remoteRelayInstance.clients[instanceId] = rc
	primaryCount := len(remoteRelayInstance.primaries)
	remoteRelayInstance.mu.Unlock()

	// Send initial state
	sendRemoteJSON(ws, map[string]interface{}{
		"type":      "connected",
		"primaries": primaryCount,
	})

	// Read loop
	for {
		var msg map[string]interface{}
		if err := ws.ReadJSON(&msg); err != nil {
			log.Printf("[REMOTE] Client %s read error: %v", instanceId, err)
			break
		}
		handleClientCommand(rc, msg)
	}

	// Unregister
	remoteRelayInstance.mu.Lock()
	delete(remoteRelayInstance.clients, instanceId)
	remoteRelayInstance.mu.Unlock()

	log.Printf("[REMOTE] Client %s disconnected", instanceId)
}

// handleRemotePrimary manages the read loop for a primary Cadence window connection.
func handleRemotePrimary(ws *websocket.Conn, instanceId string) {
	rp := &remotePrimaryConn{conn: ws, instanceId: instanceId}

	// Register
	remoteRelayInstance.mu.Lock()
	remoteRelayInstance.primaries[instanceId] = rp
	primaryCount := len(remoteRelayInstance.primaries)
	remoteRelayInstance.mu.Unlock()

	// Notify all connected clients that a primary is now available
	broadcastToClients(map[string]interface{}{
		"type":      "primary_connected",
		"primaries": primaryCount,
	})

	// Read loop
	for {
		var msg map[string]interface{}
		if err := ws.ReadJSON(&msg); err != nil {
			log.Printf("[REMOTE] Primary %s read error: %v", instanceId, err)
			break
		}
		handlePrimaryResponse(rp, msg)
	}

	// Unregister
	remoteRelayInstance.mu.Lock()
	delete(remoteRelayInstance.primaries, instanceId)
	primaryCount = len(remoteRelayInstance.primaries)
	remoteRelayInstance.mu.Unlock()

	// Notify all connected clients
	broadcastToClients(map[string]interface{}{
		"type":      "primary_disconnected",
		"primaries": primaryCount,
	})

	log.Printf("[REMOTE] Primary %s disconnected", instanceId)
}

// handleClientCommand processes a command from a remote client and forwards it
// to all connected primaries.
func handleClientCommand(rc *remoteClientConn, msg map[string]interface{}) {
	msgType, _ := msg["type"].(string)

	switch msgType {
	case "set_rate":
		// The client sets its own stream update rate (updates/sec).
		// 0 = realtime. Values are clamped to [0, 100].
		rc.setRate(toInt(msg["rate"]))

	case "list_sessions", "open_session", "send_prompt", "stop", "get_session", "respond_approval", "create_session", "set_session_settings", "get_artifact", "respond_plan", "archive_session", "get_app_config":
		// Rewrite type with cmd_ prefix and forward to all primaries.
		cmd := make(map[string]interface{}, len(msg))
		for k, v := range msg {
			cmd[k] = v
		}
		cmd["type"] = "cmd_" + msgType
		broadcastToPrimaries(cmd)

	default:
		sendRemoteJSON(rc.conn, map[string]interface{}{
			"type":    "error",
			"message": "Unknown command type: " + msgType,
		})
	}
}

// toInt converts a JSON number (float64) to an int, defaulting to 0.
func toInt(v interface{}) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	default:
		return 0
	}
}

// setRate updates the client's stream throttle rate (updates/sec; 0 = realtime).
// A fixed-cadence flush timer is (re)started so updates are delivered at the
// requested rate. If the rate is set to realtime, any pending update is flushed
// immediately.
func (rc *remoteClientConn) setRate(rate int) {
	if rate < 0 {
		rate = 0
	}
	if rate > 100 {
		rate = 100
	}
	rc.throttleMu.Lock()
	rc.rate = rate
	rc.startFlushTimerLocked()
	if rate == 0 && rc.pending != nil {
		rc.flushLocked()
	}
	rc.throttleMu.Unlock()
}

// startFlushTimerLocked (re)starts the fixed-cadence flush timer for the current
// rate. The timer fires every 1/rate seconds and flushes whatever is pending;
// it does NOT reset on each incoming update, so the delivery cadence is
// independent of how fast the model emits. The caller must hold rc.throttleMu.
func (rc *remoteClientConn) startFlushTimerLocked() {
	if rc.flushTimer != nil {
		rc.flushTimer.Stop()
		rc.flushTimer = nil
	}
	if rc.rate > 0 {
		rc.flushTimer = time.AfterFunc(rc.flushInterval(), func() {
			rc.throttleMu.Lock()
			rc.flushLocked()
			rc.startFlushTimerLocked()
			rc.throttleMu.Unlock()
		})
	}
}

// enqueueStream buffers a cumulative stream_update for this client. The latest
// update replaces any pending one (no queue of deltas needed). Delivery is
// driven by the fixed-cadence flush timer started in setRate (or immediately,
// when the rate is realtime).
func (rc *remoteClientConn) enqueueStream(msg interface{}) {
	rc.throttleMu.Lock()
	rc.pending = msg
	if rc.rate > 0 {
		// Ensure the cadence timer is running (e.g. it was stopped by a
		// transient realtime setting).
		if rc.flushTimer == nil {
			rc.startFlushTimerLocked()
		}
	} else {
		rc.flushLocked()
	}
	rc.throttleMu.Unlock()
}

// flushLocked writes the pending stream_update (if any) to the client.
// The caller must hold rc.throttleMu.
func (rc *remoteClientConn) flushLocked() {
	if rc.pending == nil {
		return
	}
	msg := rc.pending
	rc.pending = nil
	rc.mu.Lock()
	err := rc.conn.WriteJSON(msg)
	rc.mu.Unlock()
	if err != nil {
		log.Printf("[REMOTE] Error flushing stream to client %s: %v", rc.instanceId, err)
	}
}

// flushInterval returns the timer duration for the current rate.
func (rc *remoteClientConn) flushInterval() time.Duration {
	if rc.rate <= 0 {
		return 0
	}
	return time.Duration(float64(time.Second) / float64(rc.rate))
}

// sendImmediate flushes any pending stream_update first, then sends msg.
// This guarantees the "previous frame MUST render" invariant: a state
// transition (done/error/sessions/session_data) is never delivered before the
// stream snapshot it completes.
func (rc *remoteClientConn) sendImmediate(msg interface{}) {
	rc.throttleMu.Lock()
	if rc.flushTimer != nil {
		rc.flushTimer.Stop()
		rc.flushTimer = nil
	}
	rc.flushLocked()
	rc.throttleMu.Unlock()

	rc.mu.Lock()
	err := rc.conn.WriteJSON(msg)
	rc.mu.Unlock()
	if err != nil {
		log.Printf("[REMOTE] Error sending to client %s: %v", rc.instanceId, err)
	}
}

// handlePrimaryResponse relays a response from a primary window to all connected
// remote clients.
func handlePrimaryResponse(rp *remotePrimaryConn, msg map[string]interface{}) {
	msgType, _ := msg["type"].(string)

	switch msgType {
	case "sessions_response", "session_data_response", "stream_update", "done", "error", "tool_status", "session_settings_response", "artifact_response", "app_config_update":
		// Rewrite *_response types back to their client-facing names.
		out := make(map[string]interface{}, len(msg))
		for k, v := range msg {
			out[k] = v
		}
		switch msgType {
		case "sessions_response":
			out["type"] = "sessions"
		case "session_data_response":
			out["type"] = "session_data"
		}
		broadcastToClients(out)

	default:
		log.Printf("[REMOTE] Unknown primary response type: %s", msgType)
	}
}

// --- Broadcast helpers ---

// broadcastToPrimaries sends a JSON message to all connected primary windows.
func broadcastToPrimaries(msg interface{}) {
	remoteRelayInstance.mu.RLock()
	defer remoteRelayInstance.mu.RUnlock()

	for _, rp := range remoteRelayInstance.primaries {
		rp.mu.Lock()
		err := rp.conn.WriteJSON(msg)
		rp.mu.Unlock()
		if err != nil {
			log.Printf("[REMOTE] Error writing to primary %s: %v", rp.instanceId, err)
		}
	}
}

// broadcastToClients sends a JSON message to all connected remote clients.
// stream_update messages are throttled per client (queue/replace/flush); all
// other message types are state transitions and are delivered immediately,
// flushing any pending stream update first to preserve ordering.
func broadcastToClients(msg interface{}) {
	remoteRelayInstance.mu.RLock()
	clients := make([]*remoteClientConn, 0, len(remoteRelayInstance.clients))
	for _, rc := range remoteRelayInstance.clients {
		clients = append(clients, rc)
	}
	remoteRelayInstance.mu.RUnlock()

	msgType, _ := msg.(map[string]interface{})["type"].(string)
	for _, rc := range clients {
		if msgType == "stream_update" {
			rc.enqueueStream(msg)
		} else {
			rc.sendImmediate(msg)
		}
	}
}

// sendRemoteJSON writes a JSON message to a single WebSocket connection.
func sendRemoteJSON(ws *websocket.Conn, msg interface{}) {
	if err := ws.WriteJSON(msg); err != nil {
		log.Printf("[REMOTE] Error sending JSON: %v", err)
	}
}
