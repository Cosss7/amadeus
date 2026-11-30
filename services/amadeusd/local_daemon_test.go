package main

import (
	"bytes"
	"context"
	"log"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/executor"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

func TestRunLocalDoesNotAnnounceHTTPWhenRecoveryFails(t *testing.T) {
	root := t.TempDir()
	filename := filepath.Join(root, "projects.db")
	database, err := localdb.Open(filename, project.InitSchema, executor.InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	_, seedErr := database.DB.Exec(`
		insert into view_change(scope) values('state');
		create trigger reject_recovery_change before delete on view_change
		begin select raise(abort,'injected recovery failure'); end;
	`)
	closeErr := database.Close()
	if seedErr != nil {
		t.Fatal(seedErr)
	}
	if closeErr != nil {
		t.Fatal(closeErr)
	}

	var output bytes.Buffer
	previousLog := log.Writer()
	log.SetOutput(&output)
	t.Cleanup(func() { log.SetOutput(previousLog) })

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	err = runLocal(ctx, localConfig{
		Addr: "127.0.0.1:0", Database: filename,
		Execution: executionConfig{MaxConcurrent: 1, Roots: []string{root}},
		Adapter:   adapterConfig{launch: adapter.LaunchContext{DisableDiscovery: true}},
	}, nil)
	if err == nil || !strings.Contains(err.Error(), "injected recovery failure") {
		t.Fatalf("expected startup to report recovery failure, got %v", err)
	}
	if strings.Contains(output.String(), "Amadeus listening on") {
		t.Fatalf("startup announced HTTP before recovery completed: %s", output.String())
	}
}
