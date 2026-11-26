package executor

import (
	"context"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

// ObserveRuns reads only the commands still relevant to the local scheduler.
// Missing commands supply no evidence about acceptance or stopping.
func (r *Executor) ObserveRuns(ctx context.Context, commandIDs []string) ([]p.Observation, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	observations := make([]p.Observation, 0, len(commandIDs))
	for _, commandID := range commandIDs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		rec, exists, err := r.journal.get(commandID)
		if err != nil {
			return nil, err
		}
		if !exists || rec.Kind != "dispatch" {
			continue
		}
		observation := p.Observation{
			Execution: rec.Execution, InstanceID: rec.Receipt.InstanceID, LastSeq: rec.LastSeq,
			State: "unknown", Result: rec.Result, Handle: rec.Handle,
		}
		if rec.Result != nil {
			observation.State = string(rec.Result.State)
			observation.LastSeq = rec.Result.Seq
			observation.InstanceID = rec.Result.InstanceID
		} else if rec.ObservedResult == nil && r.terminals[commandID] == nil && r.active[commandID] && !r.closed {
			if session := r.sessions[rec.Execution.SessionID]; session != nil && !session.updatesClosed {
				if info := session.Info(); info.InstanceID == rec.Receipt.InstanceID && !info.Uncertain {
					switch {
					case rec.Started:
						observation.State = "running"
					case rec.Receipt.Admission == p.Accepted:
						observation.State = "accepted"
					}
				}
			} else if !rec.Started && (rec.Stage == "admitted" || rec.Stage == "opening") && rec.Receipt.Admission == p.Admitted {
				observation.State = "queued"
			}
		}
		observations = append(observations, observation)
	}
	return observations, nil
}
