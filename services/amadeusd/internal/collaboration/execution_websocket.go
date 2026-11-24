package collaboration

import (
	"context"
	"errors"
	"log"
	"net/http"

	"github.com/coder/websocket"
)

func (a *API) serveExecution(w http.ResponseWriter, request *http.Request) {
	nodeID, ok := a.authenticateNode(request)
	if !ok {
		writeError(w, 401, "unauthorized_node", "需要有效的节点登记凭据")
		return
	}
	conn, err := websocket.Accept(w, request, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(4 << 20)
	ctx := request.Context()
	if err := a.runExecutionLink(ctx, ctx, nodeID, websocketLink{conn}); err != nil && ctx.Err() == nil {
		var rejection executionPolicyError
		if errors.As(err, &rejection) {
			log.Printf("Node %s execution rejected: %v", nodeID, err)
			conn.Close(websocket.StatusPolicyViolation, string(rejection))
		} else if websocket.CloseStatus(err) == -1 && !errors.Is(err, context.Canceled) {
			log.Printf("Node %s execution connection: %v", nodeID, err)
		}
	}
}

type websocketLink struct {
	conn *websocket.Conn
}

func (link websocketLink) Read(ctx context.Context) ([]byte, error) {
	_, data, err := link.conn.Read(ctx)
	return data, err
}

func (link websocketLink) Write(ctx context.Context, data []byte) error {
	return link.conn.Write(ctx, websocket.MessageText, data)
}
