package protocol

import "fmt"

type AgentPostRequest struct {
	RequestID  string    `json:"requestId"`
	CommandID  string    `json:"commandId"`
	Execution  Execution `json:"execution"`
	InstanceID string    `json:"instanceId"`
	Body       string    `json:"body"`
}

func (AgentPostRequest) messageType() string { return "agent.post.request" }
func (m AgentPostRequest) Validate() error {
	if err := required("requestId", m.RequestID, "commandId", m.CommandID, "instanceId", m.InstanceID); err != nil {
		return err
	}
	return m.Execution.Validate()
}

type AgentPostResult struct {
	RequestID  string    `json:"requestId"`
	CommandID  string    `json:"commandId"`
	Execution  Execution `json:"execution"`
	InstanceID string    `json:"instanceId"`
	PostID     string    `json:"postId,omitempty"`
	Failure    *Failure  `json:"failure,omitempty"`
}

func (AgentPostResult) messageType() string { return "agent.post.result" }
func (m AgentPostResult) Validate() error {
	if err := (AgentPostRequest{RequestID: m.RequestID, CommandID: m.CommandID, Execution: m.Execution, InstanceID: m.InstanceID}).Validate(); err != nil {
		return err
	}
	if (m.PostID == "") == (m.Failure == nil) {
		return fmt.Errorf("agent post result requires exactly one postId or failure")
	}
	if m.Failure != nil {
		return m.Failure.Validate()
	}
	return nil
}
