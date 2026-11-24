package collaboration

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
	"github.com/coder/websocket"
)

func testAPI(t *testing.T) (*project.Service, *httptest.Server, project.User) {
	t.Helper()
	store, err := project.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	account, err := store.CreateAccount(t.Context(), "alice", "你")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(NewHandler(store, NewHub(), fstest.MapFS{"index.html": {Data: []byte("test")}}))
	t.Cleanup(server.Close)
	server.Client().Jar, err = cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	credentials, err := json.Marshal(map[string]string{"login": account.Login, "password": account.Password})
	if err != nil {
		t.Fatal(err)
	}
	call(t, server, "POST", "/api/session", string(credentials), 200, nil)
	return store, server, account.User
}

func call(t *testing.T, server *httptest.Server, method, path, body string, status int, target any) {
	t.Helper()
	request, err := http.NewRequest(method, server.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != status {
		t.Fatalf("%s %s: got %d, want %d: %s", method, path, response.StatusCode, status, data)
	}
	if target != nil {
		if err := json.Unmarshal(data, target); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRegistryAPIRejectsInvalidWritesWithoutChangingRecords(t *testing.T) {
	_, server, _ := testAPI(t)
	var node project.NodeCredentials
	call(t, server, "POST", "/api/nodes", `{"name":"Personal"}`, 201, &node)
	var agent project.RegisteredAgent
	call(t, server, "POST", "/api/agents", `{"name":"dsh","engineId":"dsh","model":"model-a","nodeId":"`+node.NodeID+`"}`, 201, &agent)
	for _, body := range []string{
		`{"name":"helper","engineId":"dsh"}`,
		`{"name":"helper","engineId":"dsh","ownerId":"other"}`,
		`{"name":"helper","engineId":"dsh","options":{"maxTokens":-1},"nodeId":"` + node.NodeID + `"}`,
		`{"name":"helper","engineId":"dsh"} {}`,
		`{"name":"helper","engineId":"dsh","options":[]}`,
	} {
		call(t, server, "POST", "/api/agents", body, 400, nil)
	}
	var errorBody struct {
		Error struct{ Code, Message string }
	}
	call(t, server, "POST", "/api/agents", `{"name":"dsh","engineId":"fake","nodeId":"`+node.NodeID+`"}`, 409, &errorBody)
	if errorBody.Error.Message == "" || errorBody.Error.Code != "conflict" {
		t.Fatal(errorBody)
	}
	call(t, server, "PUT", "/api/agents/"+agent.ID, `{"model":"changed"}`, 405, nil)
	call(t, server, "DELETE", "/api/agents/"+agent.ID, "", 405, nil)
	var saved []project.RegisteredAgent
	call(t, server, "GET", "/api/agents", "", 200, &saved)
	if len(saved) != 1 || saved[0].ID != agent.ID || saved[0].Model != "model-a" || saved[0].NodeID != node.NodeID {
		t.Fatal(saved)
	}
	call(t, server, "GET", "/api/board", "", 404, nil)
	call(t, server, "GET", "/", "", 200, nil)
}

func TestNodeConnectionRequiresEnrollmentAndProjectLocationsArePrivate(t *testing.T) {
	store, server, user := testAPI(t)
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 5*time.Second)
	defer cancel()
	token := strings.Repeat("t", 32)
	if err := store.EnrollNode(ctx, "node", "Local", token); err != nil {
		t.Fatal(err)
	}
	if err := store.EnrollNode(ctx, "other", "Other", strings.Repeat("z", 32)); err != nil {
		t.Fatal(err)
	}
	created, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", RemoteRepository: "https://example.invalid/a.git"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateProject(ctx, project.ProjectInput{Name: "B"}); err != nil {
		t.Fatal(err)
	}
	url := strings.Replace(server.URL, "http", "ws", 1) + "/ws/amadeusd"
	if conn, response, err := websocket.Dial(ctx, url, nil); err == nil {
		conn.CloseNow()
		t.Fatal("accepted unauthenticated connection")
	} else if response == nil || response.StatusCode != 401 {
		t.Fatal(response, err)
	}
	connect := func() *websocket.Conn {
		t.Helper()
		conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + token}, "X-Amadeus-Node": {"node"}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.CloseNow() })
		return conn
	}
	write := func(conn *websocket.Conn, message p.Message) {
		t.Helper()
		data, err := p.Encode("frame", message)
		if err != nil {
			t.Fatal(err)
		}
		if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
			t.Fatal(err)
		}
	}
	registration := p.Register{NodeID: "node", Name: "Local", Version: "test", MaxConcurrent: 1, Engines: []p.EngineRegistration{{ID: "dsh", Available: true, Capabilities: p.Capabilities{Interrupt: p.InterruptNone}}}}
	conn := connect()
	write(conn, registration)
	type stateView struct {
		Snapshot
		Projects      []project.Project `json:"projects"`
		DefaultNodeID string            `json:"defaultNodeId"`
	}
	var state stateView
	for {
		call(t, server, "GET", "/api/state", "", 200, &state)
		if len(state.Nodes) == 2 && state.Nodes[0].Ready {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("node did not register")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if state.DefaultNodeID != "" {
		t.Fatal(state)
	}
	var engines []engineView
	call(t, server, "GET", "/api/engines", "", 200, &engines)
	if len(engines) != 2 || !engines[0].Available {
		t.Fatal(engines)
	}
	bad := connect()
	registration.NodeID = "other"
	write(bad, registration)
	if _, _, err := bad.Read(ctx); err == nil {
		t.Fatal("accepted a registration for a different node")
	}
	write(conn, p.Heartbeat{NodeID: "another"})
	if _, _, err := conn.Read(ctx); err == nil {
		t.Fatal("accepted heartbeat for another node")
	}
	endpoint := "/api/projects/" + created.ID + "/locations"
	var location project.ProjectLocation
	call(t, server, "PUT", endpoint+"/node", `{"path":"/alice/repo","useExistingRepository":true}`, 200, &location)
	if location.NodeID != "node" || location.Path != "/alice/repo" || location.State != "queued" {
		t.Fatal(location)
	}
	bob, err := store.CreateAccount(ctx, "bob", "Bob")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.AddProjectMember(ctx, created.ID, bob.Login); err != nil {
		t.Fatal(err)
	}
	credentials, err := json.Marshal(map[string]string{"login": bob.Login, "password": bob.Password})
	if err != nil {
		t.Fatal(err)
	}
	call(t, server, "POST", "/api/session", string(credentials), 200, nil)
	var bobState stateView
	call(t, server, "GET", "/api/state", "", 200, &bobState)
	if len(bobState.Projects) != 1 || bobState.Projects[0].ID != created.ID || bobState.Projects[0].RemoteRepository != created.RemoteRepository ||
		len(bobState.Nodes) != 0 {
		t.Fatal("node registration leaked another member's local path", bobState)
	}
	var bobLocations []project.ProjectLocation
	call(t, server, "GET", endpoint, "", 200, &bobLocations)
	if len(bobLocations) != 0 {
		t.Fatal("project directory settings leaked the owner's path", bobLocations)
	}
	call(t, server, "PUT", endpoint+"/node", `{"path":"/forged"}`, 403, nil)
	call(t, server, "POST", endpoint+"/node/retry", `{"commandId":"`+location.CommandID+`"}`, 403, nil)
}
