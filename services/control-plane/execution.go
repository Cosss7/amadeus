package main

import (
	"context"
	"log"
	"net/http"
	"strings"
	"time"

	p "github.com/Cosss7/tina/packages/protocol"
	"github.com/coder/websocket"
)

type executionPeer struct {
	registration p.Register
	generation   uint64
	conn         *websocket.Conn
	cancel       context.CancelFunc
}

func (h *Hub) attachExecution(peer *executionPeer) {
	h.mu.Lock()
	id := peer.registration.NodeID
	old := h.peers[id]
	node := h.nodes[id]
	if node == nil {
		node = &Node{ID: id}
		h.nodes[id] = node
	}
	node.Name, node.Version, node.Online, node.LastSeenAt = peer.registration.Name, peer.registration.Version, true, h.now()
	node.generation++
	peer.generation = node.generation
	registration := peer.registration
	node.Registration = &registration
	h.peers[id] = peer
	h.mu.Unlock()
	if old != nil {
		old.cancel()
		old.conn.CloseNow()
	}
}

func (h *Hub) dropExecution(peer *executionPeer) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	id := peer.registration.NodeID
	if h.peers[id] != peer {
		return false
	}
	delete(h.peers, id)
	if node := h.nodes[id]; node != nil && node.generation == peer.generation {
		node.Online = false
	}
	return true
}

// This stage exposes node registration and liveness. Work dispatch is connected
// when the Thread work model is implemented; unsolicited execution facts are rejected.
func (a *API) serveExecution(w http.ResponseWriter, request *http.Request) {
	nodeID := request.Header.Get("X-Tina-Node")
	authorization := request.Header.Get("Authorization")
	if !strings.HasPrefix(authorization, "Bearer ") || !a.projects.AuthenticateNode(request.Context(), nodeID, strings.TrimPrefix(authorization, "Bearer ")) {
		writeError(w, 401, "unauthorized_node", "需要有效的节点登记凭据")
		return
	}
	conn, err := websocket.Accept(w, request, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(4 << 20)
	ctx, cancel := context.WithCancel(request.Context())
	defer cancel()
	firstCtx, firstCancel := context.WithTimeout(ctx, 5*time.Second)
	_, data, err := conn.Read(firstCtx)
	firstCancel()
	if err != nil {
		return
	}
	frame, err := p.Decode(data)
	if err != nil {
		return
	}
	registration, ok := frame.Message.(*p.Register)
	if !ok || registration.NodeID != nodeID {
		return
	}
	if err := a.projects.RegisterNode(ctx, *registration); err != nil {
		log.Printf("Node %s registration rejected: %v", nodeID, err)
		conn.Close(websocket.StatusPolicyViolation, "Project authorization does not match control plane")
		return
	}
	peer := &executionPeer{registration: *registration, conn: conn, cancel: cancel}
	a.hub.attachExecution(peer)
	defer a.hub.dropExecution(peer)
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		frame, err := p.Decode(data)
		if err != nil {
			return
		}
		heartbeat, ok := frame.Message.(*p.Heartbeat)
		if !ok || heartbeat.NodeID != nodeID {
			conn.Close(websocket.StatusPolicyViolation, "Expected heartbeat for the authenticated node")
			return
		}
		a.hub.heartbeatGeneration(nodeID, peer.generation)
	}
}
