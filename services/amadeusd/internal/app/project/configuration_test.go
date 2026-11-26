package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"reflect"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/executor"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

type projectFixture struct {
	*Service
	database *localdb.Database
}

func (s *projectFixture) Close() error { return s.database.Close() }

func testStore(t *testing.T, filename string) *projectFixture {
	t.Helper()
	database, err := localdb.Open(filename, InitSchema, executor.InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { database.Close() })
	registry := &engine.Registry{}
	for _, driver := range []engine.Driver{fake.New(), &dsh.Driver{}} {
		if err := registry.Register(driver); err != nil {
			t.Fatal(err)
		}
	}
	s := &projectFixture{Service: New(database.DB, registry, nil), database: database}
	if _, err := s.db.Exec(`insert into local_identity(id,display_name)
 values(?,?) on conflict(id) do nothing`, testUser.ID, testUser.DisplayName); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestRegistrationsAndProjectDirectoryAreIndependentAcrossRestart(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "config.db")
	s := testStore(t, filename)
	first, err := s.CreateAgent(ctx, AgentInput{Name: "dsh", EngineID: "dsh", Model: "first-model", Options: map[string]json.RawMessage{"reasoningEffort": json.RawMessage(`"off"`)}})
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.CreateAgent(ctx, AgentInput{Name: "helper", EngineID: "dsh", Model: "second-model", Options: map[string]json.RawMessage{"reasoningEffort": json.RawMessage(`"high"`)}})
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == second.ID || first.OwnerID != testUser.ID || second.OwnerID != testUser.ID {
		t.Fatal(first, second)
	}
	if _, err := s.CreateAgent(ctx, AgentInput{Name: "dsh", EngineID: "fake"}); err == nil {
		t.Fatal("duplicate name overwrote registration")
	}
	project, err := s.CreateProject(ctx, ProjectInput{Name: "A", Path: "C:/code/repo"})
	if err != nil {
		t.Fatal(err)
	}
	if location, err := s.ProjectLocation(ctx, project.ID); err != nil || location.Path != "C:/code/repo" {
		t.Fatal(location, err)
	}
	if _, err := s.db.Exec(`update registered_agent set body=json_set(body, '$.options.maxTokens', 1024) where id=?`, first.ID); err != nil {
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
	if location, err := s.ProjectLocation(ctx, project.ID); err != nil || location.ProjectID != project.ID || location.Path != "C:/code/repo" {
		t.Fatal(location, err)
	}
}

func TestInvalidRegistrationLeavesNoRecords(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := testUserContext()
	cases := []AgentInput{
		{Name: " ", EngineID: "dsh"}, {Name: "with space", EngineID: "dsh"}, {Name: "@dsh", EngineID: "dsh"},
		{Name: "x", EngineID: "unsupported"},
		{Name: "x", EngineID: "dsh", Options: map[string]json.RawMessage{"reasoningEffort": json.RawMessage(`null`)}},
		{Name: "x", EngineID: "dsh", Options: map[string]json.RawMessage{"secret": json.RawMessage(`"hidden"`)}},
		{Name: "x", EngineID: "fake", Options: map[string]json.RawMessage{"reasoningEffort": json.RawMessage(`"off"`)}},
	}
	for _, input := range cases {
		if _, err := s.CreateAgent(ctx, input); err == nil {
			t.Fatal("accepted invalid configuration", input)
		}
	}
	agents, err := s.Agents(ctx)
	if err != nil || len(agents) != 0 {
		t.Fatal(agents, err)
	}
	for _, name := range []string{"dsh-custom", "助手_2"} {
		if _, err := s.CreateAgent(ctx, AgentInput{Name: name, EngineID: "dsh"}); err != nil {
			t.Fatal(name, err)
		}
	}
}

func TestProjectDirectoryResultMatchesOriginalProjectAndCommand(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, err := s.CreateProject(ctx, ProjectInput{Name: "A", Path: "C:/code/repo"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := s.CreateProject(ctx, ProjectInput{Name: "B", Path: "C:/code/other"})
	if err != nil {
		t.Fatal(err)
	}
	requests, err := s.PendingProjectLocations(ctx)
	if err != nil || len(requests) != 2 || requests[0].ProjectID != project.ID || requests[1].ProjectID != other.ID {
		t.Fatal(requests, err)
	}
	request := requests[0]
	if marked, err := s.MarkProjectLocationDispatched(ctx, request); err != nil || !marked {
		t.Fatal(marked, err)
	}
	result := p.ProjectPrepared{CommandID: request.CommandID, ProjectID: other.ID, State: "ready", Directory: request.Directory}
	requireCode(t, s.AcceptProjectLocationResult(ctx, "spoofed", result), "conflict")
	result.ProjectID = project.ID
	if err := s.AcceptProjectLocationResult(ctx, "prepared", result); err != nil {
		t.Fatal(err)
	}
	location, err := s.ProjectLocation(ctx, project.ID)
	if err != nil || location.ResolvedPath != request.Directory {
		t.Fatal(location, err)
	}
	unprepared, err := s.ProjectLocation(ctx, other.ID)
	if err != nil || unprepared.State != "queued" || unprepared.ResolvedPath != "" {
		t.Fatal(unprepared, err)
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
	if s, err := localdb.Open(filename, InitSchema); err == nil {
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
