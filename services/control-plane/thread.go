package main

import (
	"context"
	"net/http"

	"github.com/Cosss7/tina/services/control-plane/internal/project"
)

func (a *API) taskThread(w http.ResponseWriter, r *http.Request) {
	thread, err := a.projects.Thread(r.Context(), r.URL.Query().Get("project"), r.PathValue("id"))
	if err == nil {
		err = a.describeThreadWaiting(r.Context(), &thread)
	}
	a.reply(w, thread, err, http.StatusOK)
}

func (a *API) describeThreadWaiting(ctx context.Context, thread *project.ThreadView) error {
	agents, err := a.projects.Agents(ctx, thread.ProjectID)
	if err != nil {
		return err
	}
	a.hub.mu.Lock()
	defer a.hub.mu.Unlock()
	for i, message := range thread.Messages {
		if message.State != "waiting" || message.WaitingReason != "等待可用执行资源" {
			continue
		}
		for _, agent := range agents {
			if agent.ID != message.AgentID {
				continue
			}
			node := a.hub.nodes[agent.NodeID]
			if node == nil || !node.Online || a.hub.peers[agent.NodeID] == nil || a.hub.now().Sub(node.LastSeenAt) > offlineAfter {
				thread.Messages[i].WaitingReason = "等待 Agent 执行节点连接"
			}
			break
		}
	}
	return nil
}

func (a *API) postThreadMessage(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeBody(w, r)
	if !ok {
		return
	}
	message, err := a.projects.PostMessage(r.Context(), stringField(body, "projectId"), r.PathValue("id"), stringField(body, "clientId"), stringField(body, "text"), stringField(body, "agentId"), "human:local")
	a.reply(w, message, err, http.StatusCreated)
}

func (a *API) retryThreadMessage(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeBody(w, r)
	if !ok {
		return
	}
	message, err := a.projects.RetryMessage(r.Context(), stringField(body, "projectId"), r.PathValue("id"), r.PathValue("message"), stringField(body, "clientId"), "human:local")
	a.reply(w, message, err, http.StatusAccepted)
}
