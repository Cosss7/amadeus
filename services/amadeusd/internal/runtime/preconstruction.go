package runtime

import p "github.com/Cosss7/amadeus/packages/protocol"

// These refusals prove this attempt did not construct a native runtime. Existing
// history and incomplete construction evidence must still prevent a fresh native
// session from replacing the original logical binding.
func rejectedBeforeConstruction(rec record) bool {
	if rec.Kind != "dispatch" || rec.Receipt.Admission != p.Rejected || rec.Receipt.Failure == nil || rec.Started || rec.Result != nil || rec.ObservedResult != nil || rec.Handle != nil || rec.Receipt.Handle != nil || rec.Receipt.InstanceID != "" {
		return false
	}
	switch rec.Receipt.Failure.Code {
	case "capacity", "local_policy", "node_shutdown":
		if rec.Stage != "admitted" {
			return false
		}
	case "workspace_unavailable", "tool_environment", "engine_not_opened":
		if rec.Stage != "opening" {
			return false
		}
	default:
		return false
	}
	frame, err := p.Decode([]byte(rec.Fingerprint))
	if err != nil {
		return false
	}
	dispatch, ok := frame.Message.(*p.Dispatch)
	return ok && dispatch.Resume == nil
}
