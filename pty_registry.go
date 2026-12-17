package main

import (
	"crypto/rand"
	"encoding/hex"
	"io"
	"strconv"
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// ptyIdleTimeout is how long a PTY session survives after its last subscriber
// detaches before the reaper kills it. This is what makes a terminal tab
// survive a window reload: the WS drops (detaching the last subscriber), the
// idle timer starts, and a re-attach within the window revives the session
// instead of letting it be reaped.
const ptyIdleTimeout = 5 * time.Minute

// ptyRingCap bounds the scrollback ring buffer per session (~1 MB). Late
// joiners (re-attach, split-to-window) receive the tail of this buffer so they
// see recent output instead of a blank screen.
const ptyRingCap = 1 << 20

// ptySubBuf is the per-subscriber output channel buffer. A slow subscriber's
// buffer fills and is then dropped (its in-flight output is lost) so a single
// stuck client can never block the PTY reader or the other subscribers.
const ptySubBuf = 256

// ptySpec carries everything the registry needs to own a freshly-spawned PTY.
// The caller (terminalServer) is responsible for spawning the shell (via
// startPty or the sandbox path) and handing the handle over; from then on the
// registry owns the PTY's lifecycle independently of any single connection.
type ptySpec struct {
	ptmx        io.ReadWriteCloser
	ptyCmd      *ptyProcess
	resize      func(cols, rows int)
	sbx         *SandboxHandle
	owner       string // sandbox owner label ("" when unsandboxed)
	ownerSticky bool   // true for agent `session:<id>` owners (released via handshake)
	info        wsMessage
}

// newPtyKey returns a random 128-bit hex key identifying a PTY session. It is
// stable across re-attaches and shareable across browser windows (passed as the
// `attach` query param).
func newPtyKey() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// crypto/rand failure is effectively impossible; fall back to a
		// time-based key rather than failing the connection.
		return strconv.FormatInt(time.Now().UnixNano(), 10)
	}
	return hex.EncodeToString(b[:])
}

// ringBuffer is a bounded byte ring for scrollback. append copies the data in;
// tail returns the most recent up-to-cap bytes in chronological order.
type ringBuffer struct {
	buf  []byte
	pos  int // next write index
	full bool
	cap  int
}

func newRingBuffer(cap int) *ringBuffer {
	return &ringBuffer{buf: make([]byte, cap), cap: cap}
}

// append copies data into the ring, overwriting the oldest bytes once full.
func (r *ringBuffer) append(data []byte) {
	if r == nil || len(data) == 0 {
		return
	}
	n := len(data)
	if n >= r.cap {
		// Keep only the trailing cap bytes.
		copy(r.buf, data[n-r.cap:])
		r.pos = 0
		r.full = true
		return
	}
	end := r.pos + n
	if end <= r.cap {
		copy(r.buf[r.pos:], data)
		r.pos = end
		if r.pos == r.cap {
			r.pos = 0
			r.full = true
		}
	} else {
		first := r.cap - r.pos
		copy(r.buf[r.pos:], data[:first])
		copy(r.buf, data[first:])
		r.pos = n - first
		r.full = true
	}
}

// tail returns the buffered bytes in chronological order (oldest first).
func (r *ringBuffer) tail() []byte {
	if r == nil {
		return nil
	}
	if !r.full {
		out := make([]byte, r.pos)
		copy(out, r.buf[:r.pos])
		return out
	}
	out := make([]byte, r.cap)
	copy(out, r.buf[r.pos:])
	copy(out[r.cap-r.pos:], r.buf[:r.pos])
	return out
}

// ptySession owns a single PTY process and fans its output out to any number
// of subscribers (WebSocket connections). It is created by ptyRegistry.create
// and torn down either when the shell exits or when the idle reaper fires.
type ptySession struct {
	key    string
	ptmx   io.ReadWriteCloser
	ptyCmd *ptyProcess
	resize func(cols, rows int)
	sbx    *SandboxHandle
	ring   *ringBuffer

	mu         sync.Mutex
	subs       map[chan []byte]struct{}
	lastActive time.Time
	createdAt  time.Time

	owner       string
	ownerSticky bool
	info        wsMessage

	dead       int32 // 0 alive, 1 torn down (atomic CAS guard)
	forceClose int32 // set by the last subscriber's explicit "close" message
	idleTimer  *time.Timer
}

// startReader launches the single-reader goroutine: it reads the PTY, appends
// to the scrollback ring, and fans the bytes out to every subscriber. When the
// PTY reaches EOF (shell exited) or is closed (reaper), it tears the session
// down.
func (s *ptySession) startReader() {
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := s.ptmx.Read(buf)
			if n > 0 {
				chunk := make([]byte, n)
				copy(chunk, buf[:n])
				s.ring.append(chunk)
				s.fanOut(chunk)
			}
			if err != nil {
				// PTY exited or was closed by the reaper.
				s.teardown()
				return
			}
		}
	}()
}

// fanOut non-blockingly delivers a fresh output chunk to each subscriber. A
// subscriber whose buffer is full is skipped (never blocks the PTY reader).
func (s *ptySession) fanOut(data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for ch := range s.subs {
		select {
		case ch <- data:
		default:
		}
	}
}

// attach registers a new subscriber and returns its output channel plus the
// current scrollback tail (so the late joiner can render recent history).
func (s *ptySession) attach() (chan []byte, []byte) {
	sub := make(chan []byte, ptySubBuf)
	s.mu.Lock()
	s.subs[sub] = struct{}{}
	s.lastActive = time.Now()
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
	scrollback := s.ring.tail()
	s.mu.Unlock()
	return sub, scrollback
}

// detach removes a subscriber. When the last subscriber leaves, the idle
// reaper timer is armed — unless the subscriber explicitly requested a close
// (forceClose), in which case the PTY is torn down immediately (equivalent to
// typing "exit").
func (s *ptySession) detach(sub chan []byte) {
	s.mu.Lock()
	delete(s.subs, sub)
	n := len(s.subs)
	forced := atomic.LoadInt32(&s.forceClose) != 0
	s.mu.Unlock()
	if n == 0 {
		if forced {
			log.Printf("pty session %s force-closed by last subscriber", s.key)
			s.teardown()
		} else {
			s.startIdleTimer()
		}
	}
}

// startIdleTimer arms the reaper for the next idle timeout.
func (s *ptySession) startIdleTimer() {
	s.mu.Lock()
	if s.idleTimer != nil {
		s.idleTimer.Stop()
	}
	s.idleTimer = time.AfterFunc(ptyIdleTimeout, func() {
		s.mu.Lock()
		if len(s.subs) != 0 {
			// A subscriber re-attached in the meantime.
			s.idleTimer = nil
			s.mu.Unlock()
			return
		}
		s.idleTimer = nil
		s.mu.Unlock()
		log.Printf("pty session %s idle-reaped (no subscribers for %s)", s.key, ptyIdleTimeout)
		s.teardown()
	})
	s.mu.Unlock()
}

// teardown destroys the session exactly once: closes all subscriber channels,
// kills the shell, closes the PTY master, releases a transient sandbox owner,
// and removes the session from the registry. Both the reader-EOF path and the
// idle-reaper path funnel here; the atomic guard makes it idempotent.
func (s *ptySession) teardown() {
	if !atomic.CompareAndSwapInt32(&s.dead, 0, 1) {
		return
	}
	// Close every subscriber channel so their write pumps observe EOF and stop.
	s.mu.Lock()
	for ch := range s.subs {
		close(ch)
		delete(s.subs, ch)
	}
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
	s.mu.Unlock()

	if s.ptyCmd != nil && s.ptyCmd.Kill != nil {
		s.ptyCmd.Kill()
	}
	if s.ptmx != nil {
		s.ptmx.Close()
	}
	// Release the transient (terminal) sandbox owner; sticky (agent) owners are
	// released only via the explicit `sandbox_release=1` handshake.
	if s.owner != "" && !s.ownerSticky {
		releaseOwner(s.owner)
	}
	ptyRegistry.remove(s.key)
}

// ptyRegistry is the process-wide map of live PTY sessions, keyed by a stable
// shareable key. It decouples PTY ownership from any single WebSocket.
type ptyRegistryMap struct {
	mu       sync.Mutex
	sessions map[string]*ptySession
}

var ptyRegistry = &ptyRegistryMap{sessions: make(map[string]*ptySession)}

// create registers a freshly-spawned PTY under a new key and starts its reader.
func (r *ptyRegistryMap) create(spec *ptySpec) *ptySession {
	s := &ptySession{
		key:         newPtyKey(),
		ptmx:        spec.ptmx,
		ptyCmd:      spec.ptyCmd,
		resize:      spec.resize,
		sbx:         spec.sbx,
		ring:        newRingBuffer(ptyRingCap),
		subs:        make(map[chan []byte]struct{}),
		lastActive:  time.Now(),
		createdAt:   time.Now(),
		owner:       spec.owner,
		ownerSticky: spec.ownerSticky,
		info:        spec.info,
	}
	r.mu.Lock()
	r.sessions[s.key] = s
	r.mu.Unlock()
	s.startReader()
	// Reap the child process when it exits (avoids zombies). The reader
	// goroutine handles PTY-EOF teardown; Wait just collects the exit status.
	if s.ptyCmd != nil && s.ptyCmd.Wait != nil {
		go s.ptyCmd.Wait()
	}
	log.Printf("pty session %s created (sandbox: %s)", s.key, s.info.Sandbox)
	return s
}

// attach returns the session for key, or nil if it does not exist / is dead.
func (r *ptyRegistryMap) attach(key string) *ptySession {
	r.mu.Lock()
	s := r.sessions[key]
	r.mu.Unlock()
	if s == nil || atomic.LoadInt32(&s.dead) != 0 {
		return nil
	}
	return s
}

// remove deletes a session from the map (no-op if absent).
func (r *ptyRegistryMap) remove(key string) {
	r.mu.Lock()
	delete(r.sessions, key)
	r.mu.Unlock()
}

// ptySessionInfo is the JSON-serializable summary of a live PTY session,
// served by GET /api/pty-sessions so windows with no open tabs can list and
// re-attach to sessions still alive in the registry.
type ptySessionInfo struct {
	Key         string `json:"key"`
	Subscribers int    `json:"subscribers"`
	Hostname    string `json:"hostname,omitempty"`
	Cwd         string `json:"cwd,omitempty"`
	Sandbox     string `json:"sandbox,omitempty"`
	Name        string `json:"name,omitempty"` // user-assigned tab name
	CreatedAt   int64  `json:"createdAt"` // unix seconds
}

// list returns a snapshot of every live PTY session in the registry. Dead
// sessions are skipped. The slice is safe to use after the call (no shared
// pointers escape beyond value-copied info).
func (r *ptyRegistryMap) list() []ptySessionInfo {
	r.mu.Lock()
	out := make([]ptySessionInfo, 0, len(r.sessions))
	for _, s := range r.sessions {
		if atomic.LoadInt32(&s.dead) != 0 {
			continue
		}
		s.mu.Lock()
		subs := len(s.subs)
		host := s.info.Hostname
		cwd := s.info.Cwd
		sbx := s.info.Sandbox
		name := s.info.Name
		created := s.createdAt.Unix()
		s.mu.Unlock()
		out = append(out, ptySessionInfo{
			Key:         s.key,
			Subscribers: subs,
			Hostname:    host,
			Cwd:         cwd,
			Sandbox:     sbx,
			Name:        name,
			CreatedAt:   created,
		})
	}
	r.mu.Unlock()
	return out
}
