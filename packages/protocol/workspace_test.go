package protocol_test

import (
	"bytes"
	"reflect"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestWorkspacePreparationIsIndependentOfModelExecution(t *testing.T) {
	request := p.PrepareWorkspace{CommandID: "prepare-1", NodeID: "node", ProjectID: "project", WorkspaceID: "workspace", ThreadID: "thread", Repository: "/repo"}
	ready := p.WorkspacePrepared{CommandID: request.CommandID, NodeID: request.NodeID, ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: "ready", Cwd: "/repo/.amadeus/worktrees/thread", BaseRevision: "revision"}
	failed := ready
	failed.State = "failed"
	failed.Cwd = ""
	failed.BaseRevision = ""
	failed.Failure = &p.Failure{Code: "git_unavailable", Message: "Git is unavailable"}
	for _, message := range []p.Message{request, ready, failed} {
		encoded, err := p.Encode("workspace-fact", message)
		if err != nil {
			t.Fatal(err)
		}
		for _, field := range [][]byte{[]byte(`"execution"`), []byte(`"sessionId"`), []byte(`"runId"`), []byte(`"input"`)} {
			if bytes.Contains(encoded, field) {
				t.Fatal("workspace message leaked model execution fields", string(encoded))
			}
		}
		decoded, err := p.Decode(encoded)
		if err != nil {
			t.Fatal(err)
		}
		again, err := p.Encode(decoded.ID, decoded.Message)
		if err != nil || !reflect.DeepEqual(encoded, again) {
			t.Fatal("workspace identity or result changed on the wire", string(again), err)
		}
	}
}

func TestWorkspacePreparedRejectsUnprovenOrMixedResults(t *testing.T) {
	base := p.WorkspacePrepared{CommandID: "command", NodeID: "node", ProjectID: "project", WorkspaceID: "thread", Repository: "/repo", State: "ready", Cwd: "/worktree", BaseRevision: "revision"}
	cases := map[string]p.WorkspacePrepared{}
	invalid := base
	invalid.CommandID = ""
	cases["missing command"] = invalid
	invalid = base
	invalid.State = "unknown"
	cases["unknown state"] = invalid
	invalid = base
	invalid.Cwd = ""
	cases["missing path"] = invalid
	invalid = base
	invalid.BaseRevision = ""
	cases["missing base"] = invalid
	invalid = base
	invalid.Failure = &p.Failure{Code: "error", Message: "error"}
	cases["ready with failure"] = invalid
	invalid = base
	invalid.State = "failed"
	cases["failed without reason"] = invalid
	invalid = base
	invalid.State = "failed"
	invalid.Failure = &p.Failure{Code: "error", Message: "error"}
	cases["failed claiming ready path"] = invalid
	for name, message := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := p.Encode("result", message); err == nil {
				t.Fatal("accepted invalid workspace result")
			}
		})
	}
	if _, err := p.Decode([]byte(`{"version":8,"id":"f","type":"workspace.prepare","payload":{"commandId":"c","nodeId":"n","projectId":"p","workspaceId":"w","threadId":"t","repository":"/repo","input":"hidden model request"}}`)); err == nil {
		t.Fatal("workspace prepare accepted a model input field")
	}
}
