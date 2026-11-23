package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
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
	userRoute("GET /api/engines", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, a.engines()) })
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
	mux.HandleFunc("POST /api/nodes/enroll", a.enrollNode)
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
	local, err := a.projects.LocalNodeID(r.Context())
	if err != nil {
		a.reply(w, nil, err, 200)
		return
	}
	snapshot := a.hub.Snapshot()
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
		Projects    []project.Project `json:"projects"`
		LocalNodeID string            `json:"localNodeId"`
	}{snapshot, projects, local}, nil, 200)
}

type engineView struct {
	ID          string `json:"id"`
	DefaultName string `json:"defaultName"`
	Available   bool   `json:"available"`
	Reason      string `json:"reason"`
}

func (a *API) engines() []engineView {
	views := []engineView{}
	for _, id := range []string{"dsh", "fake"} {
		view := engineView{ID: id, DefaultName: id, Reason: "尚未连接执行节点"}
		for _, node := range a.hub.Snapshot().Nodes {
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

func (a *API) enrollNode(w http.ResponseWriter, r *http.Request) {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		writeError(w, 403, "local_administration_required", "请在控制面主机登记节点")
		return
	}
	var input struct {
		NodeID string `json:"nodeId"`
		Name   string `json:"name"`
		Token  string `json:"token"`
		Local  bool   `json:"local,omitempty"`
	}
	if !decodeBody(w, r, &input) {
		return
	}
	err = a.projects.EnrollNode(r.Context(), input.NodeID, input.Name, input.Token, input.Local)
	if err == nil {
		a.hub.mu.Lock()
		node := a.hub.nodes[input.NodeID]
		if node == nil {
			node = &Node{ID: input.NodeID}
			a.hub.nodes[input.NodeID] = node
		}
		node.Name = input.Name
		a.hub.mu.Unlock()
	}
	a.reply(w, map[string]bool{"enrolled": err == nil}, err, 200)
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
