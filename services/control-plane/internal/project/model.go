package project

import "encoding/json"

const LocalUser = "local"

type Project struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Repository string `json:"repository"`
	NodeID     string `json:"nodeId"`
	CreatedAt  string `json:"createdAt"`
}

type RegisteredAgent struct {
	ID        string                     `json:"id"`
	OwnerID   string                     `json:"ownerId"`
	Name      string                     `json:"name"`
	EngineID  string                     `json:"engineId"`
	Model     string                     `json:"model,omitempty"`
	Options   map[string]json.RawMessage `json:"options,omitempty"`
	CreatedAt string                     `json:"createdAt"`
}

type AgentInput struct {
	Name     string                     `json:"name"`
	EngineID string                     `json:"engineId"`
	Model    string                     `json:"model,omitempty"`
	Options  map[string]json.RawMessage `json:"options,omitempty"`
}

type ProjectInput struct {
	Name       string `json:"name"`
	Repository string `json:"repository"`
	NodeID     string `json:"nodeId,omitempty"`
}

type NodeIdentity struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Local bool   `json:"local"`
}

type Error struct{ Code, Message string }

func (e *Error) Error() string           { return e.Message }
func problem(code, message string) error { return &Error{Code: code, Message: message} }
