package app

import (
	"bytes"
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
	"sync"
	"sync/atomic"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
)

const version = "0.1.0"

type API struct {
	projects    *project.Service
	local       project.User
	options     LocalOptions
	events      *eventStream
	executionMu sync.Mutex
	execution   atomic.Pointer[executionPeer]
}

const jsonBodyReadTimeout = 5 * time.Second
const maxJSONBodyBytes = 1 << 20

func (a *API) handler(static fs.FS) http.Handler {
	projects := a.projects
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"ok": true, "version": version, "pid": os.Getpid()})
	})
	requestIdentity := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			next(w, r.WithContext(project.WithUser(r.Context(), a.local)))
		}
	}
	userRoute := func(pattern string, handler http.HandlerFunc) {
		mux.HandleFunc(pattern, requestIdentity(handler))
	}
	jsonUserRoute := func(pattern string, handler http.HandlerFunc) {
		mux.HandleFunc(pattern, withJSONBodyReadDeadline(requestIdentity(handler)))
	}
	projectWriteRoute := func(pattern string, handler http.HandlerFunc) {
		jsonUserRoute(pattern, func(w http.ResponseWriter, r *http.Request) {
			if err := projects.RequireRouterAgent(r.Context()); err != nil {
				a.reply(w, nil, err, 200)
				return
			}
			handler(w, r)
		})
	}
	userRoute("GET /api/events", a.events.serve)
	userRoute("GET /api/state", a.state)
	userRoute("GET /api/agents", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Agents(r.Context())
		a.reply(w, v, err, 200)
	})
	jsonUserRoute("POST /api/agents", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Name     string                     `json:"name"`
			EngineID string                     `json:"engineId"`
			Model    string                     `json:"model,omitempty"`
			Options  map[string]json.RawMessage `json:"options,omitempty"`
		}
		if !decodeBody(w, r, &input, "name", "engineId") {
			return
		}
		if strings.TrimSpace(input.EngineID) == "dsh" {
			if err := a.options.Dsh.ValidateRegistration(strings.TrimSpace(input.Model), input.Options); err != nil {
				writeError(w, http.StatusBadRequest, "invalid_argument", err.Error())
				return
			}
		}
		v, err := projects.CreateAgent(r.Context(), project.AgentInput{
			Name: input.Name, EngineID: input.EngineID, Model: input.Model, Options: input.Options, NodeID: LocalNodeID,
		})
		a.reply(w, v, err, 201)
	})
	jsonUserRoute("PUT /api/router-agent", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			RegisteredAgentID string `json:"registeredAgentId"`
		}
		if !decodeBody(w, r, &input, "registeredAgentId") {
			return
		}
		router, err := projects.SetRouterAgent(r.Context(), input.RegisteredAgentID)
		a.reply(w, router, err, 200)
	})
	userRoute("GET /api/projects", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Projects(r.Context())
		a.reply(w, v, err, 200)
	})
	projectWriteRoute("POST /api/projects", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Name string `json:"name"`
			Path string `json:"path"`
		}
		if !decodeBody(w, r, &input, "name", "path") {
			return
		}
		v, err := projects.CreateProject(r.Context(), project.ProjectInput{Name: input.Name, NodeID: LocalNodeID, Path: input.Path})
		a.reply(w, v, err, 201)
	})
	userRoute("GET /api/projects/{id}/directory", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.ProjectLocation(r.Context(), r.PathValue("id"), LocalNodeID)
		a.reply(w, v.Directory(), err, 200)
	})
	projectWriteRoute("PUT /api/projects/{id}/directory", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Path string `json:"path"`
		}
		if !decodeBody(w, r, &input, "path") {
			return
		}
		v, err := projects.SetProjectLocation(r.Context(), r.PathValue("id"), LocalNodeID, input.Path)
		a.reply(w, v.Directory(), err, 200)
	})
	projectWriteRoute("POST /api/projects/{id}/directory/retry", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			CommandID string `json:"commandId"`
		}
		if !decodeBody(w, r, &input, "commandId") {
			return
		}
		v, err := projects.RetryProjectLocation(r.Context(), r.PathValue("id"), LocalNodeID, input.CommandID)
		a.reply(w, v.Directory(), err, 200)
	})
	userRoute("GET /api/threads", func(w http.ResponseWriter, r *http.Request) {
		v, err := projects.Threads(r.Context())
		a.reply(w, v, err, 200)
	})
	projectWriteRoute("POST /api/threads", func(w http.ResponseWriter, r *http.Request) {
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
	projectWriteRoute("PATCH /api/threads/{id}", func(w http.ResponseWriter, r *http.Request) {
		var input project.ThreadUpdate
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.UpdateThread(r.Context(), r.PathValue("id"), input)
		a.reply(w, v, err, 200)
	})
	projectWriteRoute("POST /api/threads/{id}/close", func(w http.ResponseWriter, r *http.Request) {
		var input struct{}
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.CloseThread(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	projectWriteRoute("POST /api/threads/{id}/reopen", func(w http.ResponseWriter, r *http.Request) {
		var input struct{}
		if !decodeBody(w, r, &input) {
			return
		}
		v, err := projects.ReopenThread(r.Context(), r.PathValue("id"))
		a.reply(w, v, err, 200)
	})
	projectWriteRoute("POST /api/threads/{id}/posts", func(w http.ResponseWriter, r *http.Request) {
		var input project.CreatePostInput
		if !decodeBody(w, r, &input, "clientId", "body") {
			return
		}
		v, err := projects.CreatePost(r.Context(), r.PathValue("id"), input)
		a.reply(w, v, err, 201)
	})
	userRoute("GET /api/threads/{id}/posts/{postId}/revisions", func(w http.ResponseWriter, r *http.Request) {
		versions, err := projects.PostRevisions(r.Context(), r.PathValue("id"), r.PathValue("postId"))
		a.reply(w, versions, err, 200)
	})
	projectWriteRoute("POST /api/threads/{id}/workspace/retry", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			CommandID string `json:"commandId"`
		}
		if !decodeBody(w, r, &input, "commandId") {
			return
		}
		v, err := projects.RetryWorkspace(r.Context(), r.PathValue("id"), project.RetryWorkspaceInput{
			NodeID: LocalNodeID, CommandID: input.CommandID,
		})
		a.reply(w, v, err, 200)
	})
	projectWriteRoute("POST /api/threads/{id}/works/{workId}/cancel", func(w http.ResponseWriter, r *http.Request) {
		var input struct{}
		if !decodeBody(w, r, &input) {
			return
		}
		work, err := projects.CancelQueuedWork(r.Context(), r.PathValue("id"), r.PathValue("workId"))
		a.reply(w, work, err, 200)
	})
	projectWriteRoute("POST /api/threads/{id}/works/{workId}/stop", func(w http.ResponseWriter, r *http.Request) {
		var input struct{}
		if !decodeBody(w, r, &input) {
			return
		}
		work, err := projects.StopWork(r.Context(), r.PathValue("id"), r.PathValue("workId"))
		a.reply(w, work, err, 200)
	})
	mux.HandleFunc("GET /api/", func(w http.ResponseWriter, r *http.Request) { writeError(w, 404, "not_found", "API 不存在") })
	mux.Handle("GET /", http.FileServerFS(static))
	return mux
}

func (a *API) state(w http.ResponseWriter, r *http.Request) {
	directory, err := a.projects.Directory(r.Context(), LocalNodeID)
	if err != nil {
		a.reply(w, nil, err, 200)
		return
	}
	snapshot := a.nodeSnapshot(directory.Nodes)
	defaultNodeID := ""
	if len(snapshot.Nodes) == 1 {
		defaultNodeID = snapshot.Nodes[0].ID
	}
	a.reply(w, struct {
		Snapshot
		Projects      []project.ProjectWithDirectory `json:"projects"`
		Agents        []project.RegisteredAgent      `json:"agents"`
		RouterAgent   project.RouterAgent            `json:"routerAgent"`
		Engines       []engineView                   `json:"engines"`
		DefaultNodeID string                         `json:"defaultNodeId"`
	}{snapshot, directory.Projects, directory.Agents, directory.Router, a.engineViews(snapshot.Nodes), defaultNodeID}, nil, 200)
}

type Snapshot struct {
	Version string     `json:"version"`
	Now     time.Time  `json:"now"`
	Nodes   []NodeView `json:"nodes"`
}

type NodeView struct {
	ID      string                 `json:"id"`
	Name    string                 `json:"name"`
	Version string                 `json:"version"`
	Ready   bool                   `json:"ready"`
	Engines []p.EngineRegistration `json:"engines"`
}

func (a *API) nodeSnapshot(nodes []project.NodeIdentity) Snapshot {
	peer := a.execution.Load()
	snapshot := Snapshot{Version: version, Now: time.Now(), Nodes: make([]NodeView, 0, len(nodes))}
	for _, node := range nodes {
		view := NodeView{ID: node.ID, Name: node.Name, Engines: []p.EngineRegistration{}}
		if peer != nil && peer.registration.NodeID == node.ID {
			view.Name = peer.registration.Name
			view.Version = peer.registration.Version
			view.Ready = true
			view.Engines = append(view.Engines, peer.registration.Engines...)
		}
		snapshot.Nodes = append(snapshot.Nodes, view)
	}
	return snapshot
}

type engineView struct {
	ID              string                 `json:"id"`
	DefaultName     string                 `json:"defaultName"`
	Available       bool                   `json:"available"`
	Reason          string                 `json:"reason"`
	Profiles        []string               `json:"profiles,omitempty"`
	DefaultProfile  string                 `json:"defaultProfile,omitempty"`
	DefaultModel    string                 `json:"defaultModel,omitempty"`
	ModelsByProfile map[string][]dsh.Model `json:"modelsByProfile,omitempty"`
}

func (a *API) engineViews(nodes []NodeView) []engineView {
	views := []engineView{}
	for _, id := range []string{"dsh", "fake"} {
		view := engineView{ID: id, DefaultName: id, Reason: "尚未连接执行节点"}
		if id == "dsh" {
			view.Profiles = a.options.Dsh.Profiles()
			view.DefaultProfile = a.options.Dsh.Profile
			view.DefaultModel = a.options.Dsh.Model
			view.ModelsByProfile = make(map[string][]dsh.Model)
			for _, profile := range view.Profiles {
				if models := a.options.Dsh.Catalog(profile); len(models) != 0 {
					view.ModelsByProfile[profile] = models
				}
			}
		}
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

func (a *API) reply(w http.ResponseWriter, value any, err error, status int) {
	if err != nil {
		var business *project.Error
		if errors.As(err, &business) {
			status := 400
			switch business.Code {
			case "unauthorized":
				status = 401
			case "forbidden", "router_agent_required":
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
