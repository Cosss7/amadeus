package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func testStore(t *testing.T, filename string) *Service {
	t.Helper()
	s, err := Open(filename)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	if _, err := s.db.Exec(`insert into user_account(id,login,display_name,password_salt,password_hash,password_memory,password_iterations,password_parallelism)
 values(?,?,?,zeroblob(16),zeroblob(32),1,1,1) on conflict(id) do nothing`, testUser.ID, testUser.ID, testUser.DisplayName); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestRegistrationsRemainIndependentAcrossProjectsNodesAndRestart(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "config.db")
	s := testStore(t, filename)
	token := strings.Repeat("t", 32)
	if err := s.EnrollNode(ctx, "node", "Local", token); err != nil {
		t.Fatal(err)
	}
	first, err := s.CreateAgent(ctx, AgentInput{NodeID: "node", Name: "dsh", EngineID: "dsh", Model: "first-model", Options: map[string]json.RawMessage{"maxTokens": json.RawMessage(`1024`)}})
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.CreateAgent(ctx, AgentInput{NodeID: "node", Name: "helper", EngineID: "dsh", Model: "second-model", Options: map[string]json.RawMessage{"maxTokens": json.RawMessage(`2048`)}})
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == second.ID || first.OwnerID != testUser.ID || second.OwnerID != testUser.ID {
		t.Fatal(first, second)
	}
	if _, err := s.CreateAgent(ctx, AgentInput{NodeID: "node", Name: "dsh", EngineID: "fake"}); err == nil {
		t.Fatal("duplicate name overwrote registration")
	}
	project, err := s.CreateProject(ctx, ProjectInput{Name: "A", RemoteRepository: "https://example.test/remote/repo.git"})
	if err != nil {
		t.Fatal(err)
	}
	if locations, err := s.ProjectLocations(ctx, project.ID); err != nil || len(locations) != 1 || locations[0].NodeID != "node" {
		t.Fatal(locations, err)
	}
	registration := p.Register{NodeID: "node", Name: "Local", Version: "test", MaxConcurrent: 1, Engines: []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Interrupt: p.InterruptNone}}}}
	if err := s.RegisterNode(ctx, registration); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	agents, err := s.Agents(ctx)
	if err != nil || !reflect.DeepEqual(agents, []RegisteredAgent{first, second}) {
		t.Fatal(agents, err)
	}
	projects, err := s.Projects(ctx)
	if err != nil || !reflect.DeepEqual(projects, []Project{project}) {
		t.Fatal(projects, err)
	}
	if nodes, err := s.OwnedNodeIdentities(ctx); err != nil || len(nodes) != 1 || nodes[0].ID != "node" {
		t.Fatal(nodes, err)
	}
	if !s.AuthenticateNode(ctx, "node", token) || s.AuthenticateNode(ctx, "node", "incorrect") {
		t.Fatal("node credentials changed")
	}
}

func TestInvalidRegistrationLeavesNoRecords(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := testUserContext()
	ensureTestNode(t, s, "node")
	cases := []AgentInput{
		{Name: " ", EngineID: "dsh"}, {Name: "with space", EngineID: "dsh"}, {Name: "@dsh", EngineID: "dsh"},
		{Name: "x", EngineID: "unsupported"},
		{Name: "x", EngineID: "dsh", Options: map[string]json.RawMessage{"maxTokens": json.RawMessage(`0`)}},
		{Name: "x", EngineID: "dsh", Options: map[string]json.RawMessage{"maxTokens": json.RawMessage(`1.5`)}},
		{Name: "x", EngineID: "dsh", Options: map[string]json.RawMessage{"reasoningEffort": json.RawMessage(`null`)}},
		{Name: "x", EngineID: "dsh", Options: map[string]json.RawMessage{"secret": json.RawMessage(`"hidden"`)}},
		{Name: "x", EngineID: "fake", Options: map[string]json.RawMessage{"maxTokens": json.RawMessage(`1`)}},
	}
	for _, input := range cases {
		input.NodeID = "node"
		if _, err := s.CreateAgent(ctx, input); err == nil {
			t.Fatal("accepted invalid configuration", input)
		}
	}
	agents, err := s.Agents(ctx)
	if err != nil || len(agents) != 0 {
		t.Fatal(agents, err)
	}
	for _, name := range []string{"dsh-custom", "助手_2"} {
		if _, err := s.CreateAgent(ctx, AgentInput{NodeID: "node", Name: name, EngineID: "dsh"}); err != nil {
			t.Fatal(name, err)
		}
	}
}

func TestProjectDirectoryCannotBePreparedByAnotherNode(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	token := strings.Repeat("a", 32)
	if err := s.EnrollNode(ctx, "node", "Local", token); err != nil {
		t.Fatal(err)
	}
	if err := s.EnrollNode(ctx, "other", "Remote", token); err != nil {
		t.Fatal(err)
	}
	project, err := s.CreateProject(ctx, ProjectInput{Name: "A", Location: &CreateProjectLocation{NodeID: "node", ProjectLocationInput: ProjectLocationInput{Path: "C:/code/repo"}}})
	if err != nil {
		t.Fatal(err)
	}
	if requests, err := s.PendingProjectLocations(ctx, "other"); err != nil || len(requests) != 0 {
		t.Fatal(requests, err)
	}
	requests, err := s.PendingProjectLocations(ctx, "node")
	if err != nil || len(requests) != 1 {
		t.Fatal(requests, err)
	}
	request := requests[0]
	if marked, err := s.MarkProjectLocationDispatched(ctx, request); err != nil || !marked {
		t.Fatal(marked, err)
	}
	result := p.ProjectPrepared{CommandID: request.CommandID, ProjectID: project.ID, NodeID: "other", State: "ready", Directory: request.Directory}
	requireCode(t, s.AcceptProjectLocationResult(ctx, "other", "spoofed", result), "conflict")
	result.NodeID = "node"
	if err := s.AcceptProjectLocationResult(ctx, "node", "prepared", result); err != nil {
		t.Fatal(err)
	}
	if err := s.EnrollNode(ctx, "node", "Overwrite", strings.Repeat("b", 32)); err == nil {
		t.Fatal("replaced enrolled credentials")
	}
	locations, err := s.ProjectLocations(ctx, project.ID)
	if err != nil || len(locations) != 1 || locations[0].ResolvedPath != request.Directory {
		t.Fatal(locations, err)
	}
}

func TestForeignDatabaseIsUnchangedWhenRejected(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "foreign.db")
	db, err := sql.Open("sqlite", filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("create table original(value text); insert into original values('keep')"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if s, err := Open(filename); err == nil {
		s.Close()
		t.Fatal("opened a foreign database")
	}
	db, err = sql.Open("sqlite", filename)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var count int
	if err := db.QueryRow("select count(*) from sqlite_master where type='table'").Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
	var value string
	if err := db.QueryRow("select value from original").Scan(&value); err != nil || value != "keep" {
		t.Fatal(value, err)
	}
}

var testUser = User{ID: "test-user", DisplayName: "你"}

func testUserContext() context.Context {
	return WithUser(context.Background(), testUser)
}
