package executor

import (
	"reflect"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestRestartDropsOldObservationCopiesAndKeepsOriginalResult(t *testing.T) {
	config := testConfig(t)
	r := testExecutor(t, config)
	defer func() { _ = r.Close() }()
	command := testDispatch(config)
	if err := r.Handle(t.Context(), &command); err != nil {
		t.Fatal(err)
	}
	finished := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	const legacy = `{"version":1,"id":"old-snapshot","type":"reconcile.response","payload":{"nodeId":"node","requestId":"prior-query","observations":[]}}`
	if _, err := r.journal.db.Exec("insert into outbox(id,frame) values(?,?)", "old-snapshot", []byte(legacy)); err != nil {
		t.Fatal(err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	config.projectDirectory = ""
	r = testExecutor(t, config)
	frames, err := r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	pendingResult := false
	for _, frame := range frames {
		if notice, ok := frame.Message.(*p.LocalResultReady); ok && notice.CommandID == command.CommandID {
			pendingResult = true
		}
	}
	observations, err := r.ObserveRuns(t.Context(), []string{command.CommandID})
	if err != nil || !pendingResult || len(observations) != 1 || !reflect.DeepEqual(observations[0].Result, finished.Result) {
		t.Fatal("restart did not preserve the durable execution result", pendingResult, observations, err)
	}
}
