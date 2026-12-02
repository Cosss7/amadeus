package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/testkit"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

func testAPI(t *testing.T) (*project.Service, *httptest.Server) {
	t.Helper()
	store, server := testAPIUnconfigured(t)
	configureTestRouter(t, server)
	return store, server
}

func testAPIUnconfigured(t *testing.T, drivers ...testkit.Driver) (*project.Service, *httptest.Server) {
	t.Helper()
	database, err := localdb.Open(":memory:", project.InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { database.Close() })
	adapter := testAdapter(t, drivers...)
	events := NewEventStream()
	projects := project.New(database.DB, adapter, events.Publish)
	static := fstest.MapFS{"index.html": {Data: []byte("test")}}
	server := httptest.NewServer(NewHandler(static, projects, adapter, events))
	t.Cleanup(server.Close)
	return projects, server
}

func testAdapter(t *testing.T, drivers ...testkit.Driver) *adapter.Adapter {
	t.Helper()
	adapter, err := testkit.NewAdapter(t.Context(), append([]testkit.Driver{testkit.NewFake(), availableDSH{&testkit.DSHDriver{}}}, drivers...)...)
	if err != nil {
		t.Fatal(err)
	}
	return adapter
}

type availableDSH struct{ *testkit.DSHDriver }

func (d availableDSH) Probe(context.Context, p.SessionConfig) (testkit.Probe, error) {
	return testkit.Probe{Available: true, Capabilities: d.Definition().Capabilities}, nil
}

func (availableDSH) DiscoverRegistration(context.Context) error { return nil }

type reviewDriver struct{ *testkit.FakeDriver }

func (d reviewDriver) Definition() testkit.Definition {
	definition := d.FakeDriver.Definition()
	definition.ID = "review"
	return definition
}

func (reviewDriver) RegistrationChoices() adapter.RegistrationChoices {
	return adapter.RegistrationChoices{
		Models:                  []adapter.Model{{ID: "review-model", ReasoningEfforts: []string{"high"}}},
		SupportsReasoningEffort: true,
	}
}

func (reviewDriver) ValidateRegistration(model string, options p.DriverOptions) error {
	if model != "review-model" || options.ReasoningEffort != "high" {
		return errors.New("review requires review-model and high reasoning effort")
	}
	return nil
}

func TestAgentRegistrationUsesEachDriverCatalogAndValidation(t *testing.T) {
	_, server := testAPIUnconfigured(t, reviewDriver{testkit.NewFake()})
	var state struct {
		Drivers []driverView
	}
	call(t, server, "GET", "/api/state", "", 200, &state)
	index := slices.IndexFunc(state.Drivers, func(view driverView) bool { return view.ID == "review" })
	if index == -1 {
		t.Fatal("review driver missing from catalog")
	}
	view := state.Drivers[index]
	if !view.Available || !view.SupportsReasoningEffort || len(view.Models) != 1 ||
		view.Models[0].ID != "review-model" || !slices.Equal(view.Models[0].ReasoningEfforts, []string{"high"}) {
		t.Fatalf("unexpected driver catalog: %+v", view)
	}

	call(t, server, "POST", "/api/agents", `{"name":"reviewer","driverId":"review","model":"review-model","options":{"reasoningEffort":"low"}}`, 400, nil)
	call(t, server, "POST", "/api/agents", `{"name":"reviewer","driverId":"review","model":"review-model","options":{"reasoningEffort":"high","unsupported":true}}`, 400, nil)
	call(t, server, "POST", "/api/agents", `{"name":"reviewer","driverId":" review ","model":" review-model ","options":{"reasoningEffort":"high"}}`, 201, nil)
	var agents []project.RegisteredAgent
	call(t, server, "GET", "/api/agents", "", 200, &agents)
	if len(agents) != 1 || agents[0].DriverID != "review" || agents[0].Model != "review-model" || agents[0].Options.ReasoningEffort != "high" {
		t.Fatalf("unexpected registered agents: %+v", agents)
	}
}

func configureTestRouter(t *testing.T, server *httptest.Server) project.RouterAgent {
	t.Helper()
	var router project.RouterAgent
	call(t, server, "PUT", "/api/router-agent", `{"driverId":"fake"}`, 200, &router)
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
	_, server := testAPIUnconfigured(t)
	var agent project.RegisteredAgent
	call(t, server, "POST", "/api/agents", `{"name":"dsh","driverId":"dsh","model":"model-a"}`, 201, &agent)
	for _, body := range []string{
		`{"name":"helper","driverId":"dsh","nodeId":"local-node"}`,
		`{"name":"helper","driverId":"dsh","ownerId":"other"}`,
		`{"name":"helper","driverId":"dsh","options":{"maxTokens":4096}}`,
		`{"name":"helper","driverId":"dsh"} {}`,
		`{"name":"helper","driverId":"dsh","options":[]}`,
	} {
		call(t, server, "POST", "/api/agents", body, 400, nil)
	}
	var errorBody struct {
		Error struct{ Code, Message string }
	}
	call(t, server, "POST", "/api/agents", `{"name":"dsh","driverId":"fake"}`, 409, &errorBody)
	if errorBody.Error.Message == "" || errorBody.Error.Code != "conflict" {
		t.Fatal(errorBody)
	}
	call(t, server, "GET", "/api/agents/"+agent.ID, "", 404, nil)
	call(t, server, "PUT", "/api/agents/"+agent.ID, `{"model":"changed"}`, 405, nil)
	call(t, server, "DELETE", "/api/agents/"+agent.ID, "", 405, nil)
	var saved []project.RegisteredAgent
	call(t, server, "GET", "/api/agents", "", 200, &saved)
	if len(saved) != 1 || saved[0].ID != agent.ID || saved[0].Model != "model-a" {
		t.Fatal(saved)
	}
	call(t, server, "GET", "/api/board", "", 404, nil)
	call(t, server, "GET", "/", "", 200, nil)
}

func TestLocalAPIRestrictsDirectoriesAndNetworkOrigins(t *testing.T) {
	_, server := testAPI(t)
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
