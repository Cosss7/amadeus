package project

import (
	"encoding/json"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type Project struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	CreatorID string `json:"creatorId"`
	CreatedAt string `json:"createdAt"`
}

type RegisteredAgent struct {
	ID        string                     `json:"id"`
	OwnerID   string                     `json:"ownerId"`
	NodeID    string                     `json:"nodeId"`
	Name      string                     `json:"name"`
	EngineID  string                     `json:"engineId"`
	Model     string                     `json:"model,omitempty"`
	Options   map[string]json.RawMessage `json:"options,omitempty"`
	CreatedAt string                     `json:"createdAt"`
}

func (a *RegisteredAgent) UnmarshalJSON(data []byte) error {
	type storedAgent RegisteredAgent
	var stored storedAgent
	if err := json.Unmarshal(data, &stored); err != nil {
		return err
	}
	delete(stored.Options, "maxTokens")
	if len(stored.Options) == 0 {
		stored.Options = nil
	}
	*a = RegisteredAgent(stored)
	return nil
}

type AgentInput struct {
	Name     string                     `json:"name"`
	EngineID string                     `json:"engineId"`
	NodeID   string                     `json:"nodeId"`
	Model    string                     `json:"model,omitempty"`
	Options  map[string]json.RawMessage `json:"options,omitempty"`
}

type ProjectInput struct {
	Name, NodeID, Path string
}

type ProjectLocation struct {
	ProjectID    string     `json:"projectId"`
	NodeID       string     `json:"nodeId"`
	Path         string     `json:"path"`
	CommandID    string     `json:"commandId"`
	State        string     `json:"state"`
	ResolvedPath string     `json:"resolvedPath,omitempty"`
	Git          bool       `json:"git,omitempty"`
	Failure      *p.Failure `json:"failure,omitempty"`
}

type NodeIdentity struct {
	ID   string
	Name string
}

type Author struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Name string `json:"name"`
}

type Post struct {
	ID            string   `json:"id"`
	ThreadID      string   `json:"threadId"`
	Sequence      int64    `json:"sequence"`
	Author        Author   `json:"author"`
	Body          string   `json:"body"`
	CreatedAt     string   `json:"createdAt"`
	EditedAt      string   `json:"editedAt,omitempty"`
	EditedBy      *Author  `json:"editedBy,omitempty"`
	Mention       *Mention `json:"mention,omitempty"`
	ReplyToPostID string   `json:"replyToPostId,omitempty"`
	NeedsReply    bool     `json:"needsReply,omitempty"`
	Work          *Work    `json:"work,omitempty"`
}

type PostRevision struct {
	Body      string `json:"body"`
	Author    Author `json:"author"`
	CreatedAt string `json:"createdAt"`
}

type Mention struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Name string `json:"name"`
}

type MentionInput struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

type ThreadAgent struct {
	ID                string `json:"id"`
	ThreadID          string `json:"threadId"`
	RegisteredAgentID string `json:"registeredAgentId"`
	Name              string `json:"name"`
	SessionID         string `json:"sessionId"`
	CreatedAt         string `json:"createdAt"`
}

type Session struct {
	ID                    string                 `json:"id"`
	ThreadID              string                 `json:"threadId,omitempty"`
	ProjectID             string                 `json:"projectId,omitempty"`
	RegisteredAgentID     string                 `json:"registeredAgentId,omitempty"`
	RouterConfig          *RouterExecutionConfig `json:"routerConfig,omitempty"`
	CreatedAt             string                 `json:"createdAt"`
	NodeID                string                 `json:"nodeId,omitempty"`
	WorkspaceID           string                 `json:"workspaceId,omitempty"`
	Handle                *p.SessionHandle       `json:"handle,omitempty"`
	MayExist              bool                   `json:"mayExist,omitempty"`
	LastPostSequence      int64                  `json:"lastPostSequence,omitempty"`
	ReceivedPostSequences []int64                `json:"receivedPostSequences,omitempty"`
}

type Work struct {
	ID                 string          `json:"id"`
	ThreadID           string          `json:"threadId"`
	PostID             string          `json:"postId"`
	InitiatorID        string          `json:"initiatorId"`
	ThreadAgentID      string          `json:"threadAgentId,omitempty"`
	RouterAgentID      string          `json:"routerAgentId,omitempty"`
	PreparesWorkID     string          `json:"preparesWorkId,omitempty"`
	ThreadAgentName    string          `json:"threadAgentName"`
	SessionID          string          `json:"sessionId"`
	NodeID             string          `json:"nodeId"`
	Sequence           int64           `json:"sequence"`
	State              string          `json:"state"`
	CreatedAt          string          `json:"createdAt"`
	Failure            *p.Failure      `json:"failure,omitempty"`
	PendingFeedbackFor string          `json:"pendingFeedbackFor,omitempty"`
	StopID             string          `json:"stopId,omitempty"`
	CanStop            bool            `json:"canStop,omitempty"`
	Diagnostic         *WorkDiagnostic `json:"diagnostic,omitempty"`
	InputAccepted      bool            `json:"inputAccepted,omitempty"`
	CleanupPending     bool            `json:"cleanupPending,omitempty"`
}

type WorkDiagnostic struct {
	Phase   string `json:"phase"`
	Message string `json:"message"`
}

type Run struct {
	ID                    string                         `json:"id"`
	WorkID                string                         `json:"workId"`
	ThreadID              string                         `json:"threadId"`
	RegisteredAgentID     string                         `json:"registeredAgentId,omitempty"`
	Dispatch              p.Dispatch                     `json:"dispatch"`
	MentionTargets        []Mention                      `json:"mentionTargets"`
	BackgroundFrom        int64                          `json:"backgroundFrom"`
	BackgroundThrough     int64                          `json:"backgroundThrough"`
	InitialPostSequences  []int64                        `json:"initialPostSequences,omitempty"`
	State                 string                         `json:"state"`
	Sent                  bool                           `json:"sent"`
	InstanceID            string                         `json:"instanceId,omitempty"`
	LastSeq               uint64                         `json:"lastSeq"`
	CleanupSeq            uint64                         `json:"cleanupSeq"`
	InputAccepted         bool                           `json:"inputAccepted"`
	Started               bool                           `json:"started"`
	NativeObserved        bool                           `json:"nativeObserved"`
	SessionMayExistBefore bool                           `json:"sessionMayExistBefore"`
	NeedsReconcile        bool                           `json:"needsReconcile"`
	Rejected              bool                           `json:"rejected"`
	Retryable             bool                           `json:"retryable"`
	Receipt               *p.Receipt                     `json:"receipt,omitempty"`
	Result                *p.Result                      `json:"result,omitempty"`
	Cleanup               *p.StopEvidence                `json:"cleanup,omitempty"`
	NodeHeld              bool                           `json:"nodeHeld"`
	ThreadHeld            bool                           `json:"threadHeld"`
	CreatedAt             string                         `json:"createdAt"`
	Failure               *p.Failure                     `json:"failure,omitempty"`
	Issues                map[p.ExecutionPhase]p.Failure `json:"issues,omitempty"`
	FinalPostID           string                         `json:"finalPostId,omitempty"`
	PublicationFailure    *p.Failure                     `json:"publicationFailure,omitempty"`
	FeedbackFor           string                         `json:"feedbackFor,omitempty"`
}

type WorkStop struct {
	ID        string     `json:"id"`
	WorkID    string     `json:"workId"`
	RunID     string     `json:"runId"`
	ThreadID  string     `json:"threadId"`
	Request   p.Cancel   `json:"request"`
	Sent      bool       `json:"sent"`
	State     string     `json:"state"`
	Receipt   *p.Receipt `json:"receipt,omitempty"`
	Failure   *p.Failure `json:"failure,omitempty"`
	CreatedAt string     `json:"createdAt"`
}

type Thread struct {
	ID        string   `json:"id"`
	ProjectID string   `json:"projectId"`
	CreatorID string   `json:"creatorId"`
	Title     string   `json:"title"`
	Tags      []string `json:"tags,omitempty"`
	ClosedAt  string   `json:"closedAt,omitempty"`
	CreatedAt string   `json:"createdAt"`
}

type ThreadUpdate struct {
	Title *string   `json:"title,omitempty"`
	Tags  *[]string `json:"tags,omitempty"`
}

type PostPreview struct {
	ID        string `json:"id"`
	Excerpt   string `json:"excerpt"`
	Author    Author `json:"author"`
	CreatedAt string `json:"createdAt"`
}

type ThreadSummary struct {
	Thread
	ProjectName     string       `json:"projectName"`
	LastPost        PostPreview  `json:"lastPost"`
	PendingQuestion *PostPreview `json:"pendingQuestion,omitempty"`
}

type ThreadDetail struct {
	Thread       Thread        `json:"thread"`
	Project      Project       `json:"project"`
	Posts        []Post        `json:"posts"`
	ThreadAgents []ThreadAgent `json:"threadAgents"`
	Workspaces   []Workspace   `json:"workspaces"`
}

type Workspace struct {
	ID              string     `json:"id"`
	ThreadID        string     `json:"threadId"`
	ProjectID       string     `json:"projectId"`
	NodeID          string     `json:"nodeId"`
	Repository      string     `json:"repository"`
	CommandID       string     `json:"commandId"`
	State           string     `json:"state"`
	Cwd             string     `json:"cwd,omitempty"`
	BaseRevision    string     `json:"baseRevision,omitempty"`
	Failure         *p.Failure `json:"failure,omitempty"`
	LocationFailure *p.Failure `json:"locationFailure,omitempty"`
	CreatedAt       string     `json:"createdAt"`
	UpdatedAt       string     `json:"updatedAt"`
}

type RetryWorkspaceInput struct {
	CommandID string `json:"commandId"`
	NodeID    string `json:"nodeId"`
}

type CreateThreadInput struct {
	ClientID  string        `json:"clientId"`
	Title     string        `json:"title"`
	ProjectID string        `json:"projectId"`
	Tags      []string      `json:"tags,omitempty"`
	Body      string        `json:"body"`
	Mention   *MentionInput `json:"mention,omitempty"`
}

type CreatePostInput struct {
	ClientID      string        `json:"clientId"`
	Body          string        `json:"body"`
	Mention       *MentionInput `json:"mention,omitempty"`
	ReplyToPostID string        `json:"replyToPostId,omitempty"`
}

type Error struct{ Code, Message string }

func (e *Error) Error() string           { return e.Message }
func problem(code, message string) error { return &Error{Code: code, Message: message} }
