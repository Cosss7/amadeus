package collaboration

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"strings"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
)

const version = "0.1.0"

type API struct {
	projects *project.Service
	hub      *Hub
}

const jsonBodyReadTimeout = 5 * time.Second
const maxJSONBodyBytes = 1 << 20

func NewHandler(projects *project.Service, hub *Hub, static fs.FS) http.Handler {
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
	mux.HandleFunc("POST /api/session", withJSONBodyReadDeadline(accounts.login))
	mux.HandleFunc("GET /api/session", accounts.current)
	mux.HandleFunc("DELETE /api/session", accounts.logout)
	userRoute := func(pattern string, handler http.HandlerFunc) {
		mux.HandleFunc(pattern, accounts.requireUser(handler))
	}
	jsonUserRoute := func(pattern string, handler http.HandlerFunc) {
		mux.HandleFunc(pattern, withJSONBodyReadDeadline(accounts.requireUser(handler)))
	}
	userRoute("GET /api/state", a.state)
	userRoute("GET /api/engines", func(w http.ResponseWriter, r *http.Request) {
		snapshot, err := a.ownedNodeSnapshot(r.Context())
		a.reply(w, engineViews(snapshot.Nodes), err, 200)
	})
	userRoute("GET /api/nodes", func(w http.ResponseWriter, r *http.Request) {
		snapshot, err := a.ownedNodeSnapshot(r.Context())
		a.reply(w, snapshot.Nodes, err, 200)
	})
	userRoute("GET /api/nodes/{id}", a.ownedNode)
	jsonUserRoute("POST /api/nodes", a.createNode)
	userRoute("GET /api/agents", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Agents(r.Context())
		a.reply(w, v, err, 200)
	})
	userRoute("GET /api/agents/{id}", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Agent(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("POST /api/agents", func(w http.ResponseWriter, r *http.Request) {
		var input project.AgentInput
		if !decodeBody(w, r, &input, "name", "engineId", "nodeId") {
			return
		}
		v, err := projects.CreateAgent(r.Context(), input)
		a.reply(w, v, err, 201)
	})
	userRoute("GET /api/projects", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Projects(r.Context())
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("POST /api/projects", func(w http.ResponseWriter, r *http.Request) {
		var input project.ProjectInput
		if !decodeBody(w, r, &input, "name") {
			return
		}
		v, err := projects.CreateProject(r.Context(), input)
		a.reply(w, v, err, 201)
	})
	userRoute("GET /api/projects/{id}/locations", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.ProjectLocations(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("PUT /api/projects/{id}/locations/{nodeId}", func(w http.ResponseWriter, r *http.Request) {
		var input project.ProjectLocationInput
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.SetProjectLocation(r.Context(), r.PathValue("id"), r.PathValue("nodeId"), input)
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("POST /api/projects/{id}/locations/{nodeId}/retry", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			CommandID string `json:"commandId"`
		}
		if !decodeBody(w, r, &input, "commandId") {
			return
		}
		v, err := projects.RetryProjectLocation(r.Context(), r.PathValue("id"), r.PathValue("nodeId"), input.CommandID)
		a.reply(w, v, err, 200)
	})
	userRoute("GET /api/projects/{id}/members", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.ProjectMembers(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("POST /api/projects/{id}/members", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Login string `json:"login"`
		}
		if !decodeBody(w, r, &input, "login") {
			return
		}
		v, err := projects.AddProjectMember(r.Context(), r.PathValue("id"), input.Login)
		a.reply(w, v, err, 200)
	})
	userRoute("GET /api/threads", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Threads(r.Context())
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("POST /api/threads", func(w http.ResponseWriter, r *http.Request) {
		var input project.CreateThreadInput
		if !decodeBody(w, r, &input, "clientId", "title", "projectId", "body") {
			return
		}
		v, err := projects.CreateThread(r.Context(), input)
		a.reply(w, v, err, 201)
	})
	userRoute("GET /api/threads/{id}", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Thread(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("POST /api/threads/{id}/posts", func(w http.ResponseWriter, r *http.Request) {
		var input project.CreatePostInput
		if !decodeBody(w, r, &input, "clientId", "body") {
			return
		}
		v, err := projects.CreatePost(r.Context(), r.PathValue("id"), input)
		a.reply(w, v, err, 201)
	})
	jsonUserRoute("POST /api/threads/{id}/workspace/retry", func(w http.ResponseWriter, r *http.Request) {
		var input project.RetryWorkspaceInput
		if !decodeBody(w, r, &input, "nodeId", "commandId") {
			return
		}
		v, err := projects.RetryWorkspace(r.Context(), r.PathValue("id"), input)
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("POST /api/threads/{id}/works/{workId}/cancel", func(w http.ResponseWriter, r *http.Request) {
		var input struct{}
		if !decodeBody(w, r, &input) {
			return
		}
		work, err := projects.CancelQueuedWork(r.Context(), r.PathValue("id"), r.PathValue("workId"))
		a.reply(w, work, err, 200)
	})
	jsonUserRoute("POST /api/threads/{id}/works/{workId}/stop", func(w http.ResponseWriter, r *http.Request) {
		var input struct{}
		if !decodeBody(w, r, &input) {
			return
		}
		work, err := projects.StopWork(r.Context(), r.PathValue("id"), r.PathValue("workId"))
		a.reply(w, work, err, 200)
	})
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
			view = NodeView{ID: node.ID, Name: node.Name, Engines: []p.EngineRegistration{}}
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

func (a *API) createNode(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Name string `json:"name"`
	}
	if !decodeBody(w, r, &input, "name") {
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

func withJSONBodyReadDeadline(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Body != http.NoBody {
			if err := http.NewResponseController(w).SetReadDeadline(time.Now().Add(jsonBodyReadTimeout)); err != nil {
				if r.ProtoMajor == 1 {
					w.Header().Set("Connection", "close")
				}
				log.Printf("Set JSON body read deadline: %v", err)
				writeError(w, http.StatusInternalServerError, "internal_error", "请求失败")
				return
			}
		}
		next(w, r)
	}
}

func decodeBody(w http.ResponseWriter, r *http.Request, target any, required ...string) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
		if r.ProtoMajor == 1 && r.Body != http.NoBody {
			w.Header().Set("Connection", "close")
		}
		writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "请求的 Content-Type 必须是 application/json")
		return false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxJSONBodyBytes))
	if err != nil {
		var limit *http.MaxBytesError
		switch {
		case errors.As(err, &limit):
			writeError(w, http.StatusRequestEntityTooLarge, "content_too_large", "请求正文不能超过 1 MiB")
		case errors.Is(err, os.ErrDeadlineExceeded):
			if r.ProtoMajor == 1 {
				w.Header().Set("Connection", "close")
			}
			writeError(w, http.StatusRequestTimeout, "request_timeout", "读取请求正文超时")
		default:
			writeError(w, http.StatusBadRequest, "invalid_argument", "无法读取请求正文")
		}
		return false
	}
	if r.Body != http.NoBody {
		_ = http.NewResponseController(w).SetReadDeadline(time.Time{})
	}

	if err := validateJSONObject(body, required); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_argument", err.Error())
		return false
	}
	if err := jsonv2.Unmarshal(body, target, jsonv2.RejectUnknownMembers(true)); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_argument", "无效的请求字段："+err.Error())
		return false
	}
	return true
}

func validateJSONObject(body []byte, required []string) error {
	decoder := jsontext.NewDecoder(bytes.NewReader(body))
	first, err := decoder.ReadToken()
	if err != nil {
		return fmt.Errorf("无效的请求正文：%w", err)
	}
	if first.Kind() != jsontext.KindBeginObject {
		return errors.New("请求正文必须是 JSON 对象")
	}

	missing := make(map[string]struct{}, len(required))
	for _, name := range required {
		missing[name] = struct{}{}
	}
	for decoder.StackDepth() > 0 {
		token, err := decoder.ReadToken()
		if err != nil {
			return fmt.Errorf("无效的请求正文：%w", err)
		}
		if token.Kind() == jsontext.KindNull {
			return fmt.Errorf("请求字段 %q 不能为 null", decoder.StackPointer())
		}
		if len(missing) > 0 && decoder.StackDepth() == 1 && token.Kind() == jsontext.KindString {
			// Object names and values are counted separately. Names have odd indexes.
			if _, count := decoder.StackIndex(1); count%2 == 1 {
				delete(missing, token.String())
			}
		}
	}
	if _, err := decoder.ReadToken(); err != io.EOF {
		return errors.New("请求正文只能包含一个 JSON 对象")
	}
	for _, name := range required {
		if _, ok := missing[name]; ok {
			return fmt.Errorf("缺少必填请求字段 %q", name)
		}
	}
	return nil
}

func writeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Printf("Failed to write response: %v", err)
	}
}
