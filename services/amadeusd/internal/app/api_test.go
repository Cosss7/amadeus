package app

import (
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
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

func testAPI(t *testing.T) (*project.Service, *httptest.Server) {
	t.Helper()
	store, server := testAPIUnconfigured(t)
	configureTestRouter(t, server)
	return store, server
}

func testAPIUnconfigured(t *testing.T, drivers ...engine.Driver) (*project.Service, *httptest.Server) {
	t.Helper()
	database, err := localdb.Open(":memory:", project.InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { database.Close() })
	registry := testEngineRegistry(t, drivers...)
	events := NewEventStream()
	projects := project.New(database.DB, registry, testEngineReports(drivers...), events.Publish)
	static := fstest.MapFS{"index.html": {Data: []byte("test")}}
	server := httptest.NewServer(NewHandler(static, projects, registry, events))
	t.Cleanup(server.Close)
	return projects, server
}

func testEngineRegistry(t *testing.T, drivers ...engine.Driver) *engine.Registry {
	t.Helper()
	registry := &engine.Registry{}
	for _, driver := range append([]engine.Driver{fake.New(), &dsh.Driver{}}, drivers...) {
		if err := registry.Register(driver); err != nil {
			t.Fatal(err)
		}
	}
	return registry
}

func testEngineReports(drivers ...engine.Driver) []p.EngineRegistration {
	reports := []p.EngineRegistration{{ID: "fake", Available: true}, {ID: "dsh", Available: true}}
	for _, driver := range drivers {
		reports = append(reports, p.EngineRegistration{ID: driver.Definition().ID, Available: true})
	}
	return reports
}

type reviewEngine struct{ *fake.Driver }

func (d reviewEngine) Definition() engine.Definition {
	definition := d.Driver.Definition()
	definition.ID = "review"
	return definition
}

func (reviewEngine) RegistrationChoices() engine.RegistrationChoices {
	return engine.RegistrationChoices{
		Models:                  []engine.Model{{ID: "review-model", ReasoningEfforts: []string{"high"}}},
		SupportsReasoningEffort: true,
	}
}

func (reviewEngine) ValidateRegistration(model string, options p.EngineOptions) error {
	if model != "review-model" || options.ReasoningEffort != "high" {
		return errors.New("review requires review-model and high reasoning effort")
	}
	return nil
}

func TestAgentRegistrationUsesEachEngineCatalogAndValidation(t *testing.T) {
	_, server := testAPIUnconfigured(t, reviewEngine{fake.New()})
	var state struct {
		Engines []engineView
	}
	call(t, server, "GET", "/api/state", "", 200, &state)
	index := slices.IndexFunc(state.Engines, func(view engineView) bool { return view.ID == "review" })
	if index == -1 {
		t.Fatal("review engine missing from catalog")
	}
	view := state.Engines[index]
	if !view.Available || !view.SupportsReasoningEffort || len(view.Models) != 1 ||
		view.Models[0].ID != "review-model" || !slices.Equal(view.Models[0].ReasoningEfforts, []string{"high"}) {
		t.Fatalf("unexpected engine catalog: %+v", view)
	}

	call(t, server, "POST", "/api/agents", `{"name":"reviewer","engineId":"review","model":"review-model","options":{"reasoningEffort":"low"}}`, 400, nil)
	call(t, server, "POST", "/api/agents", `{"name":"reviewer","engineId":"review","model":"review-model","options":{"reasoningEffort":"high","unsupported":true}}`, 400, nil)
	call(t, server, "POST", "/api/agents", `{"name":"reviewer","engineId":" review ","model":" review-model ","options":{"reasoningEffort":"high"}}`, 201, nil)
	var agents []project.RegisteredAgent
	call(t, server, "GET", "/api/agents", "", 200, &agents)
	if len(agents) != 1 || agents[0].EngineID != "review" || agents[0].Model != "review-model" || agents[0].Options.ReasoningEffort != "high" {
		t.Fatalf("unexpected registered agents: %+v", agents)
	}
}

func configureTestRouter(t *testing.T, server *httptest.Server) project.RouterAgent {
	t.Helper()
	var router project.RouterAgent
	call(t, server, "PUT", "/api/router-agent", `{"engineId":"fake"}`, 200, &router)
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
	call(t, server, "POST", "/api/agents", `{"name":"dsh","engineId":"dsh","model":"model-a"}`, 201, &agent)
	for _, body := range []string{
		`{"name":"helper","engineId":"dsh","nodeId":"local-node"}`,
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
