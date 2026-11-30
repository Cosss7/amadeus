package executor

import (
	"context"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

func TestJournalOwnershipUntilExecutorCloses(t *testing.T) {
	config := testConfig(t)
	r := testExecutor(t, config)
	if duplicate, err := localdb.Open(config.databasePath, InitSchema); err == nil {
		duplicate.Close()
		t.Fatal("two daemons own the same ledger")
	}
	dispatch := testDispatch(config)
	dispatch.Config.Model = "test/wait"
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	before := waitRecord(t, r, func(rec record) bool { return rec.Started })
	if err := r.Quiesce(); err != nil {
		t.Fatal(err)
	}
	stopped := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if stopped.Result.State != p.Cancelled || !stopped.Result.Stop.ConfirmsStop() || stopped.Result.InstanceID != before.Receipt.InstanceID {
		t.Fatal(stopped)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	database, err := localdb.Open(config.databasePath, InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	database.Close()
}
