package project

import "slices"

func applyAcceptedPostSequences(session *Session, run Run) {
	if !run.InputAccepted {
		return
	}
	if len(run.InitialPostSequences) != 0 {
		pending := append(session.ReceivedPostSequences, run.InitialPostSequences...)
		slices.Sort(pending)
		pending = slices.Compact(pending)
		for len(pending) != 0 && pending[0] <= session.LastPostSequence+1 {
			session.LastPostSequence = max(session.LastPostSequence, pending[0])
			pending = pending[1:]
		}
		session.ReceivedPostSequences = pending
	} else if run.BackgroundThrough > session.LastPostSequence {
		session.LastPostSequence = run.BackgroundThrough
		session.ReceivedPostSequences = slices.DeleteFunc(session.ReceivedPostSequences, func(sequence int64) bool {
			return sequence <= session.LastPostSequence
		})
	}
}
