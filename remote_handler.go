package main

import (
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"

	"github.com/gorilla/websocket"
)

// remoteClientPageHandler serves the standalone remote client page.
// In serve mode (--serve app/) it serves the live file from the serve
// directory so edits are reflected without a rebuild; otherwise it falls
// back to the embedded snapshot.
func remoteClientPageHandler(w http.ResponseWriter, r *http.Request) {
	if !checkRequestAuthorization(r) {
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
		return checkRequestAuthorization(req)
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
	rc := &remoteClientConn{conn: ws, instanceId: instanceId}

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
	case "list_sessions", "open_session", "send_prompt", "stop", "get_session", "respond_approval", "create_session":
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

// handlePrimaryResponse relays a response from a primary window to all connected
// remote clients.
func handlePrimaryResponse(rp *remotePrimaryConn, msg map[string]interface{}) {
	msgType, _ := msg["type"].(string)

	switch msgType {
	case "sessions_response", "session_data_response", "stream_update", "done", "error":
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
func broadcastToClients(msg interface{}) {
	remoteRelayInstance.mu.RLock()
	defer remoteRelayInstance.mu.RUnlock()

	for _, rc := range remoteRelayInstance.clients {
		rc.mu.Lock()
		err := rc.conn.WriteJSON(msg)
		rc.mu.Unlock()
		if err != nil {
			log.Printf("[REMOTE] Error writing to client %s: %v", rc.instanceId, err)
		}
	}
}

// sendRemoteJSON writes a JSON message to a single WebSocket connection.
func sendRemoteJSON(ws *websocket.Conn, msg interface{}) {
	if err := ws.WriteJSON(msg); err != nil {
		log.Printf("[REMOTE] Error sending JSON: %v", err)
	}
}
