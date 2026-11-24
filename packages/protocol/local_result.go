package protocol

// LocalResultReady identifies a durable result pending in the shared database.
// The frame ID identifies the pending entry, and the result stays in the ledger.
type LocalResultReady struct {
	CommandID string
}

func (LocalResultReady) messageType() string { return "local.result.ready" }

func (m LocalResultReady) Validate() error { return required("commandId", m.CommandID) }
