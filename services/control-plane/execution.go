package main

import (
	"context"
	"log"
	"net/http"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/coder/websocket"
)

type executionPeer struct {
	registration       p.Register
	generation         uint64
	conn               *websocket.Conn
	cancel             context.CancelFunc
	reconcileMu        sync.Mutex
	reconciliations    map[string]uint64
	reconcileNext      uint64
	reconcileApplied   uint64
	lastReconciliation time.Time
	stopSent           map[string]time.Time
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

// Workspace preparation is independent of engine execution. Execution facts
// without a corresponding product request remain rejected.
func (a *API) serveExecution(w http.ResponseWriter, request *http.Request) {
	nodeID, ok := a.authenticateNode(request)
	if !ok {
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
		conn.Close(websocket.StatusPolicyViolation, "Node registration does not match control plane")
		return
	}
	peer := &executionPeer{registration: *registration, conn: conn, cancel: cancel}
	if err := a.attachNodeExecution(ctx, peer); err != nil {
		log.Printf("Node %s execution recovery: %v", nodeID, err)
		return
	}
	defer a.detachNodeExecution(peer)
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		if err := a.dispatchRequests(ctx, peer); err != nil && ctx.Err() == nil {
			log.Printf("Node %s request connection: %v", nodeID, err)
		}
		cancel()
		conn.CloseNow()
	}()
	defer func() {
		cancel()
		conn.CloseNow()
		<-writerDone
	}()
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		frame, err := p.Decode(data)
		if err != nil {
			return
		}
		switch message := frame.Message.(type) {
		case *p.Heartbeat:
			if message.NodeID != nodeID {
				return
			}
			a.hub.heartbeatGeneration(nodeID, peer.generation)
		case *p.WorkspacePrepared:
			if err := a.projects.AcceptWorkspaceResult(ctx, nodeID, frame.ID, *message); err != nil {
				log.Printf("Node %s workspace result rejected: %v", nodeID, err)
				conn.Close(websocket.StatusPolicyViolation, "Workspace result does not match a persisted request")
				return
			}
			if err := writeExecution(ctx, conn, "ack-"+frame.ID, p.Ack{NodeID: nodeID, MessageID: frame.ID}); err != nil {
				return
			}
		case *p.ProjectPrepared:
			if err := a.projects.AcceptProjectLocationResult(ctx, nodeID, frame.ID, *message); err != nil {
				log.Printf("Node %s project directory result rejected: %v", nodeID, err)
				conn.Close(websocket.StatusPolicyViolation, "Project directory result does not match a persisted request")
				return
			}
			if err := writeExecution(ctx, conn, "ack-"+frame.ID, p.Ack{NodeID: nodeID, MessageID: frame.ID}); err != nil {
				return
			}
		case *p.Receipt, *p.Event, *p.Result:
			if err := a.projects.AcceptExecutionFact(ctx, nodeID, frame.ID, message); err != nil {
				log.Printf("Node %s execution fact rejected: %v", nodeID, err)
				conn.Close(websocket.StatusPolicyViolation, "Execution fact does not match a persisted command")
				return
			}
			if err := writeExecution(ctx, conn, "ack-"+frame.ID, p.Ack{NodeID: nodeID, MessageID: frame.ID}); err != nil {
				return
			}
		case *p.ReconcileResponse:
			if err := a.acceptReconciliation(ctx, peer, frame.ID, *message); err != nil {
				log.Printf("Node %s reconciliation rejected: %v", nodeID, err)
				conn.Close(websocket.StatusPolicyViolation, "Reconciliation does not match persisted execution")
				return
			}
			if err := writeExecution(ctx, conn, "ack-"+frame.ID, p.Ack{NodeID: nodeID, MessageID: frame.ID}); err != nil {
				return
			}
		case *p.AgentPostRequest:
			result, err := a.projects.AcceptPostRequest(ctx, nodeID, frame.ID, *message)
			if err != nil {
				log.Printf("Node %s agent post request rejected: %v", nodeID, err)
				conn.Close(websocket.StatusPolicyViolation, "Agent post does not match a persisted execution")
				return
			}
			// The committed decision is the acknowledgement. The node keeps its
			// stable request pending until this result has been saved locally.
			if err := writeExecution(ctx, conn, "agent-post-result-"+message.RequestID, result); err != nil {
				return
			}
		default:
			conn.Close(websocket.StatusPolicyViolation, "Unexpected execution fact")
			return
		}
	}
}

func writeExecution(ctx context.Context, conn *websocket.Conn, id string, message p.Message) error {
	data, err := p.Encode(id, message)
	if err != nil {
		return err
	}
	writeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return conn.Write(writeCtx, websocket.MessageText, data)
}

func (a *API) dispatchRequests(ctx context.Context, peer *executionPeer) error {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	sent := map[string]time.Time{}
	for {
		a.hub.mu.Lock()
		current := a.hub.peers[peer.registration.NodeID] == peer && a.hub.nodes[peer.registration.NodeID].Online
		a.hub.mu.Unlock()
		if current {
			locations, err := a.projects.PendingProjectLocations(ctx, peer.registration.NodeID)
			if err != nil {
				return err
			}
			pending := map[string]time.Time{}
			for _, request := range locations {
				last := sent[request.CommandID]
				pending[request.CommandID] = last
				if !last.IsZero() && time.Since(last) < 5*time.Second {
					continue
				}
				ready, err := a.projects.MarkProjectLocationDispatched(ctx, request)
				if err != nil {
					return err
				}
				if !ready {
					continue
				}
				if err := writeExecution(ctx, peer.conn, request.CommandID, request); err != nil {
					return err
				}
				pending[request.CommandID] = time.Now()
			}
			requests, err := a.projects.PendingWorkspaceRequests(ctx, peer.registration)
			if err != nil {
				return err
			}
			for _, request := range requests {
				last := sent[request.CommandID]
				pending[request.CommandID] = last
				if !last.IsZero() && time.Since(last) < 5*time.Second {
					continue
				}
				ready, err := a.projects.MarkWorkspaceDispatched(ctx, request)
				if err != nil {
					return err
				}
				if !ready {
					continue
				}
				if err := writeExecution(ctx, peer.conn, request.CommandID, request); err != nil {
					return err
				}
				pending[request.CommandID] = time.Now()
			}
			sent = pending
			if err := a.dispatchRuns(ctx, peer); err != nil {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}
