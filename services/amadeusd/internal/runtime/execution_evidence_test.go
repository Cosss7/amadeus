package runtime

import (
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestAcceptanceAndOriginalSubmissionFailureSurviveEitherDeliveryOrder(t *testing.T) {
	for _, acceptanceFirst := range []bool{false, true} {
		name := "failure-first"
		if acceptanceFirst {
			name = "acceptance-first"
		}
		t.Run(name, func(t *testing.T) {
			config := testConfig(t)
			r := testRuntime(t, config)
			defer r.Close()
			dispatch := testDispatch(config)
			base := p.Receipt{CommandID: dispatch.CommandID, Execution: dispatch.Execution, InstanceID: "native-instance", NodeAdmitted: true, Admission: p.Admitted}
			accepted, failed := base, base
			accepted.Admission, accepted.NativeMessageID = p.Accepted, "queued-message"
			failed.Admission, failed.Phase = p.Unknown, p.PhaseSubmit
			failed.Failure = &p.Failure{Code: "submit_timeout", Message: "transport timed out after writing the request"}
			receipts := []p.Receipt{failed, accepted}
			if acceptanceFirst {
				receipts[0], receipts[1] = receipts[1], receipts[0]
			}
			rec := record{Kind: "dispatch", Stage: "submitting", CommandID: dispatch.CommandID, Execution: dispatch.Execution, Receipt: base}
			for _, receipt := range receipts {
				r.mu.Lock()
				err := r.saveSubmissionLocked(rec, receipt)
				r.mu.Unlock()
				if err != nil {
					t.Fatal(err)
				}
				rec = waitRecord(t, r, func(record) bool { return true })
			}
			if rec.Receipt.Admission != p.Accepted || rec.Receipt.NativeMessageID != "queued-message" ||
				rec.SubmissionFailure == nil || rec.SubmissionFailure.Message != failed.Failure.Message || !rec.Receipt.NodeAdmitted {
				t.Fatal("submission evidence regressed", rec)
			}
			if err := r.journal.recover(); err != nil {
				t.Fatal(err)
			}
			recovered := waitRecord(t, r, func(rec record) bool { return rec.hasIssue(p.PhaseObserve) })
			if recovered.Receipt.Admission != p.Accepted || recovered.SubmissionFailure.Message != failed.Failure.Message {
				t.Fatal("restart rewrote the input evidence", recovered)
			}
		})
	}
}
