package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"slices"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/control-plane/internal/project"
)

type API struct {
	projects *project.Service
	hub      *Hub
}

func newHandler(projects *project.Service, hub *Hub, static fs.FS) http.Handler {
	a := &API{projects: projects, hub: hub}
	if nodes, err := projects.NodeIdentities(context.Background()); err == nil {
		for _, node := range nodes {
			hub.nodes[node.ID] = &Node{ID: node.ID, Name: node.Name}
		}
	} else {
		log.Printf("Restore node directory: %v", err)
	}
	if registrations, err := projects.Registrations(context.Background()); err == nil {
		for _, registration := range registrations {
			copy := registration
			hub.nodes[copy.NodeID] = &Node{ID: copy.NodeID, Name: copy.Name, Version: copy.Version, Registration: &copy}
		}
	} else {
		log.Printf("Restore node registrations: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"ok": true, "version": version})
	})
	accounts := newAccountSessions(projects)
	mux.HandleFunc("POST /api/session", accounts.login)
	mux.HandleFunc("GET /api/session", accounts.current)
	mux.HandleFunc("DELETE /api/session", accounts.logout)
	userRoute := func(pattern string, handler http.HandlerFunc) {
		mux.HandleFunc(pattern, accounts.requireUser(handler))
	}
	userRoute("GET /api/state", a.state)
	userRoute("GET /api/engines", func(w http.ResponseWriter, r *http.Request) {
		snapshot, err := a.ownedNodeSnapshot(r.Context())
		a.reply(w, engineViews(snapshot.Nodes), err, 200)
	})
	userRoute("GET /api/nodes", func(w http.ResponseWriter, r *http.Request) {
		snapshot, err := a.ownedNodeSnapshot(r.Context())
		for i := range snapshot.Nodes {
			snapshot.Nodes[i].Projects = []p.ProjectAuthorization{}
		}
		a.reply(w, snapshot.Nodes, err, 200)
	})
	userRoute("GET /api/nodes/{id}", a.ownedNode)
	userRoute("POST /api/nodes", a.createNode)
	userRoute("GET /api/agents", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Agents(r.Context())
		a.reply(w, v, err, 200)
	})
	userRoute("GET /api/agents/{id}", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Agent(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	userRoute("POST /api/agents", func(w http.ResponseWriter, r *http.Request) {
		var input project.AgentInput
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.CreateAgent(r.Context(), input)
		a.reply(w, v, err, 201)
	})
	userRoute("GET /api/projects", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Projects(r.Context())
		a.reply(w, v, err, 200)
	})
	userRoute("POST /api/projects", func(w http.ResponseWriter, r *http.Request) {
		var input project.ProjectInput
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.CreateProject(r.Context(), input)
		a.reply(w, v, err, 201)
	})
	userRoute("GET /api/projects/{id}/members", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.ProjectMembers(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	userRoute("POST /api/projects/{id}/members", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Login string `json:"login"`
		}
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.AddProjectMember(r.Context(), r.PathValue("id"), input.Login)
		a.reply(w, v, err, 200)
	})
	userRoute("GET /api/threads", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Threads(r.Context())
		a.reply(w, v, err, 200)
	})
	userRoute("POST /api/threads", func(w http.ResponseWriter, r *http.Request) {
		var input project.CreateThreadInput
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.CreateThread(r.Context(), input)
		a.reply(w, v, err, 201)
	})
	userRoute("GET /api/threads/{id}", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Thread(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	userRoute("POST /api/threads/{id}/posts", func(w http.ResponseWriter, r *http.Request) {
		var input project.CreatePostInput
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.CreatePost(r.Context(), r.PathValue("id"), input)
		a.reply(w, v, err, 201)
	})
	userRoute("POST /api/threads/{id}/workspace/retry", func(w http.ResponseWriter, r *http.Request) {
		var input project.RetryWorkspaceInput
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.RetryWorkspace(r.Context(), r.PathValue("id"), input)
		a.reply(w, v, err, 200)
	})
	userRoute("POST /api/threads/{id}/works/{workId}/cancel", func(w http.ResponseWriter, r *http.Request) {
		var input struct{}
		if !decodeBody(w, r, &input) {
			return
		}
		work, err := projects.CancelQueuedWork(r.Context(), r.PathValue("id"), r.PathValue("workId"))
		a.reply(w, work, err, 200)
	})
	userRoute("POST /api/threads/{id}/works/{workId}/stop", func(w http.ResponseWriter, r *http.Request) {
		var input struct{}
		if !decodeBody(w, r, &input) {
			return
		}
		work, err := projects.StopWork(r.Context(), r.PathValue("id"), r.PathValue("workId"))
		a.reply(w, work, err, 200)
	})
	mux.HandleFunc("GET /api/nodes/projects", a.nodeProjects)
	mux.HandleFunc("GET /ws/amadeusd", a.serveExecution)
	mux.HandleFunc("GET /api/", func(w http.ResponseWriter, r *http.Request) { writeError(w, 404, "not_found", "API 不存在") })
	mux.Handle("GET /", http.FileServerFS(static))
	return mux
}

func (a *API) state(w http.ResponseWriter, r *http.Request) {
	projects, err := a.projects.Projects(r.Context())
	if err != nil {
		a.reply(w, nil, err, 200)
		return
	}
	snapshot, err := a.ownedNodeSnapshot(r.Context())
	if err != nil {
		a.reply(w, nil, err, 200)
		return
	}
	defaultNodeID := ""
	if len(snapshot.Nodes) == 1 {
		defaultNodeID = snapshot.Nodes[0].ID
	}
	localProjects := make(map[string]project.Project, len(projects))
	for _, project := range projects {
		if project.Repository != "" {
			localProjects[project.ID] = project
		}
	}
	for i := range snapshot.Nodes {
		node := &snapshot.Nodes[i]
		node.Projects = slices.DeleteFunc(node.Projects, func(grant p.ProjectAuthorization) bool {
			project, allowed := localProjects[grant.ID]
			return !allowed || project.NodeID != node.ID || project.Repository != grant.Repository
		})
	}
	a.reply(w, struct {
		Snapshot
		Projects      []project.Project `json:"projects"`
		DefaultNodeID string            `json:"defaultNodeId"`
	}{snapshot, projects, defaultNodeID}, nil, 200)
}

func (a *API) ownedNodeSnapshot(ctx context.Context) (Snapshot, error) {
	nodes, err := a.projects.OwnedNodeIdentities(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	snapshot := a.hub.Snapshot()
	byID := make(map[string]NodeView, len(snapshot.Nodes))
	for _, node := range snapshot.Nodes {
		byID[node.ID] = node
	}
	snapshot.Nodes = make([]NodeView, 0, len(nodes))
	for _, node := range nodes {
		view, connected := byID[node.ID]
		if !connected {
			view = NodeView{ID: node.ID, Name: node.Name, Projects: []p.ProjectAuthorization{}, Engines: []p.EngineRegistration{}}
		}
		snapshot.Nodes = append(snapshot.Nodes, view)
	}
	return snapshot, nil
}

func (a *API) ownedNode(w http.ResponseWriter, r *http.Request) {
	snapshot, err := a.ownedNodeSnapshot(r.Context())
	if err != nil {
		a.reply(w, nil, err, 200)
		return
	}
	for _, node := range snapshot.Nodes {
		if node.ID == r.PathValue("id") {
			node.Projects = []p.ProjectAuthorization{}
			a.reply(w, node, nil, 200)
			return
		}
	}
	writeError(w, 404, "not_found", "执行节点不存在")
}

type engineView struct {
	ID          string `json:"id"`
	DefaultName string `json:"defaultName"`
	Available   bool   `json:"available"`
	Reason      string `json:"reason"`
}

func engineViews(nodes []NodeView) []engineView {
	views := []engineView{}
	for _, id := range []string{"dsh", "fake"} {
		view := engineView{ID: id, DefaultName: id, Reason: "尚未连接执行节点"}
		for _, node := range nodes {
			if !node.Ready {
				continue
			}
			if view.Reason == "尚未连接执行节点" {
				view.Reason = "已连接节点未提供该引擎"
			}
			for _, engine := range node.Engines {
				if engine.ID != id {
					continue
				}
				if engine.Available {
					view.Available = true
					view.Reason = ""
					break
				}
				view.Reason = engine.Diagnostic
				if view.Reason == "" {
					view.Reason = "引擎当前不可用"
				}
			}
			if view.Available {
				break
			}
		}
		views = append(views, view)
	}
	return views
}

func (a *API) authenticateNode(r *http.Request) (string, bool) {
	nodeID := r.Header.Get("X-Amadeus-Node")
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return nodeID, ok && a.projects.AuthenticateNode(r.Context(), nodeID, token)
}

func (a *API) nodeProjects(w http.ResponseWriter, r *http.Request) {
	nodeID, ok := a.authenticateNode(r)
	if !ok {
		writeError(w, 401, "unauthorized_node", "需要有效的节点登记凭据")
		return
	}
	projects, err := a.projects.NodeProjects(r.Context(), nodeID)
	a.reply(w, projects, err, 200)
}

func (a *API) createNode(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Name string `json:"name"`
	}
	if !decodeBody(w, r, &input) {
		return
	}
	credentials, err := a.projects.CreateNode(r.Context(), input.Name)
	if err == nil {
		a.hub.mu.Lock()
		if a.hub.nodes[credentials.NodeID] == nil {
			a.hub.nodes[credentials.NodeID] = &Node{ID: credentials.NodeID, Name: credentials.Name}
		}
		a.hub.mu.Unlock()
	}
	a.reply(w, credentials, err, 201)
}

func (a *API) reply(w http.ResponseWriter, value any, err error, status int) {
	if err != nil {
		var business *project.Error
		if errors.As(err, &business) {
			status := 400
			switch business.Code {
			case "unauthorized":
				status = 401
			case "forbidden":
				status = 403
			case "not_found":
				status = 404
			case "conflict":
				status = 409
			}
			writeError(w, status, business.Code, business.Message)
		} else {
			log.Printf("API request failed: %v", err)
			writeError(w, 500, "internal_error", "请求失败")
		}
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	writeJSON(w, value)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	writeJSON(w, map[string]any{"error": map[string]string{"code": code, "message": message}})
}

func decodeBody(w http.ResponseWriter, r *http.Request, target any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	var raw json.RawMessage
	if err := decoder.Decode(&raw); err != nil {
		writeError(w, 400, "invalid_argument", "无效的请求正文："+err.Error())
		return false
	}
	if len(raw) == 0 || raw[0] != '{' {
		writeError(w, 400, "invalid_argument", "请求正文必须是 JSON 对象")
		return false
	}
	fields := json.NewDecoder(bytes.NewReader(raw))
	fields.DisallowUnknownFields()
	if err := fields.Decode(target); err != nil {
		writeError(w, 400, "invalid_argument", "无效的请求正文："+err.Error())
		return false
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		writeError(w, 400, "invalid_argument", "请求正文只能包含一个 JSON 对象")
		return false
	}
	return true
}
