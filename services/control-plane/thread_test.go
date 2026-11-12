package main

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/Cosss7/tina/services/control-plane/internal/project"
)

func TestThreadAPIPersistsMessagesAndEnforcesProjectIdentity(t *testing.T) {
	store, server := testAPI(t)
	ctx := context.Background()
	p, err := store.CreateProject(ctx, "thread-project", "协作项目", "human:local")
	if err != nil {
		t.Fatal(err)
	}
	other, err := store.CreateProject(ctx, "other-project", "另一项目", "human:local")
	if err != nil {
		t.Fatal(err)
	}
	task, err := store.CreateDemand(ctx, p.ID, "持续协作", "保留已有决定", "human:local")
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/tasks/" + task.ID
	var initial project.ThreadView
	call(t, server, "GET", base+"/thread?project="+p.ID, "", 200, &initial)
	if initial.TaskID != task.ID || len(initial.Messages) != 0 {
		t.Fatal(initial)
	}
	post := func(clientID, text, agentID string, status int, target any) {
		body, err := json.Marshal(map[string]string{"projectId": p.ID, "clientId": clientID, "text": text, "agentId": agentID})
		if err != nil {
			t.Fatal(err)
		}
		call(t, server, "POST", base+"/messages", string(body), status, target)
	}
	var saved, duplicate project.ThreadMessage
	post("saved-once", "采用方案 A", "", 201, &saved)
	post("saved-once", "采用方案 A", "", 201, &duplicate)
	if saved.ID != duplicate.ID {
		t.Fatal("retrying a saved message created another message", saved, duplicate)
	}
	post("saved-once", "改成方案 B", "", 409, nil)
	post("", "缺少提交身份", "", 400, nil)
	post("blank", " \n ", "", 400, nil)
	agents, err := store.Agents(ctx, p.ID)
	if err != nil {
		t.Fatal(err)
	}
	var mentioned project.ThreadMessage
	post("mention-once", "请说明下一步", agents[0].ID, 201, &mentioned)
	if mentioned.AgentID != agents[0].ID || mentioned.State != "waiting" {
		t.Fatal("an unavailable Agent should keep a waiting request", mentioned)
	}
	if _, err := store.ConfigureAgent(ctx, p.ID, agents[0].ID, agents[0].Name, "fake", "offline-node", ".", "human:local"); err != nil {
		t.Fatal(err)
	}
	var offline project.ThreadView
	call(t, server, "GET", base+"/thread?project="+p.ID, "", 200, &offline)
	if offline.Messages[1].WaitingReason != "等待 Agent 执行节点连接" {
		t.Fatal("a known offline node should have a specific waiting reason", offline.Messages[1])
	}
	otherAgents, err := store.Agents(ctx, other.ID)
	if err != nil {
		t.Fatal(err)
	}
	post("cross-project-agent", "不应投给其他项目", otherAgents[0].ID, 404, nil)
	call(t, server, "GET", base+"/thread?project="+other.ID, "", 404, nil)
	call(t, server, "POST", base+"/messages", `{"projectId":"`+other.ID+`","clientId":"cross-task","text":"跨项目"}`, 404, nil)
	call(t, server, "POST", base+"/messages/"+mentioned.ID+"/retry", `{"projectId":"`+other.ID+`","clientId":"retry-cross"}`, 404, nil)
	var after project.ThreadView
	call(t, server, "GET", base+"/thread?project="+p.ID, "", 200, &after)
	if len(after.Messages) != 2 {
		t.Fatal("invalid submissions altered the Thread", after)
	}
	board, err := store.Board(ctx, p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if board.Cards[0].Status != "todo" || len(board.Cards[0].Runs) != 0 || len(board.Approvals) != 0 {
		t.Fatal("messages changed task business state", board)
	}
}
