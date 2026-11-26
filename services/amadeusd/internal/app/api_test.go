package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

func testAPI(t *testing.T) (*project.Service, *httptest.Server, project.User) {
	t.Helper()
	store, server, user := testAPIUnconfigured(t)
	configureTestRouter(t, server)
	return store, server, user
}

func testAPIUnconfigured(t *testing.T) (*project.Service, *httptest.Server, project.User) {
	t.Helper()
	database, err := localdb.Open(":memory:", project.InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { database.Close() })
	api, err := NewLocal(t.Context(), database.DB, LocalOptions{})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(api.Handler(fstest.MapFS{"index.html": {Data: []byte("test")}}))
	t.Cleanup(server.Close)
	return api.projects, server, api.local
}

func configureTestRouter(t *testing.T, server *httptest.Server) project.RouterAgent {
	t.Helper()
	var agent project.RegisteredAgent
	call(t, server, "POST", "/api/agents", `{"name":"router-executor","engineId":"fake"}`, 201, &agent)
	var router project.RouterAgent
	call(t, server, "PUT", "/api/router-agent", `{"registeredAgentId":"`+agent.ID+`"}`, 200, &router)
	return router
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
	_, server, _ := testAPIUnconfigured(t)
	var agent project.RegisteredAgent
	call(t, server, "POST", "/api/agents", `{"name":"dsh","engineId":"dsh","model":"model-a"}`, 201, &agent)
	for _, body := range []string{
		`{"name":"helper","engineId":"dsh","nodeId":"` + LocalNodeID + `"}`,
		`{"name":"helper","engineId":"dsh","ownerId":"other"}`,
		`{"name":"helper","engineId":"dsh","options":{"maxTokens":4096}}`,
		`{"name":"helper","engineId":"dsh"} {}`,
		`{"name":"helper","engineId":"dsh","options":[]}`,
	} {
		call(t, server, "POST", "/api/agents", body, 400, nil)
	}
	var errorBody struct {
		Error struct{ Code, Message string }
	}
	call(t, server, "POST", "/api/agents", `{"name":"dsh","engineId":"fake"}`, 409, &errorBody)
	if errorBody.Error.Message == "" || errorBody.Error.Code != "conflict" {
		t.Fatal(errorBody)
	}
	call(t, server, "GET", "/api/agents/"+agent.ID, "", 404, nil)
	call(t, server, "PUT", "/api/agents/"+agent.ID, `{"model":"changed"}`, 405, nil)
	call(t, server, "DELETE", "/api/agents/"+agent.ID, "", 405, nil)
	var saved []project.RegisteredAgent
	call(t, server, "GET", "/api/agents", "", 200, &saved)
	if len(saved) != 1 || saved[0].ID != agent.ID || saved[0].Model != "model-a" || saved[0].NodeID != LocalNodeID {
		t.Fatal(saved)
	}
	call(t, server, "GET", "/api/board", "", 404, nil)
	call(t, server, "GET", "/", "", 200, nil)
}

func TestLocalAPIRestrictsDirectoriesAndNetworkOrigins(t *testing.T) {
	_, server, _ := testAPI(t)
	call(t, server, "GET", "/api/session", "", 404, nil)
	call(t, server, "GET", "/api/nodes", "", 404, nil)
	call(t, server, "GET", "/ws/amadeusd", "", 404, nil)
	call(t, server, "POST", "/api/projects", `{"name":"bare"}`, 400, nil)
	body := `{"name":"local","path":"/project"}`
	var local project.Project
	call(t, server, "POST", "/api/projects", body, 201, &local)
	call(t, server, "GET", "/api/projects/"+local.ID+"/members", "", 404, nil)
	call(t, server, "POST", "/api/projects", `{"name":"other","path":"/project","nodeId":"another-node"}`, 400, nil)
	call(t, server, "PUT", "/api/projects/"+local.ID+"/directory", `{"path":"/other","nodeId":"another-node"}`, 400, nil)
	call(t, server, "POST", "/api/projects", strings.Replace(body, `"name":`, `"remoteRepository":"https://example.invalid/repo","name":`, 1), 400, nil)

	for _, tc := range []struct{ host, origin string }{{"example.invalid", ""}, {"", "http://example.invalid"}} {
		request, err := http.NewRequest("POST", server.URL+"/api/projects", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if tc.host != "" {
			request.Host = tc.host
		}
		if tc.origin != "" {
			request.Header.Set("Origin", tc.origin)
		}
		request.Header.Set("Content-Type", "application/json")
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusForbidden {
			t.Fatalf("accepted request from %+v: %d", tc, response.StatusCode)
		}
	}
}
