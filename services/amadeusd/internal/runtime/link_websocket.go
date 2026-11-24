package runtime

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"time"

	"github.com/coder/websocket"
)

func (r *Runtime) Run(ctx context.Context) error {
	u, err := url.Parse(r.config.URL)
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Host == "" || u.User != nil || r.config.Token == "" {
		return fmt.Errorf("a ws/wss control-plane URL and enrollment token are required")
	}
	for ctx.Err() == nil {
		if err := r.connect(ctx); err != nil && ctx.Err() == nil {
			log.Printf("control-plane link disconnected: %v", err)
		}
		timer := time.NewTimer(300 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
	return ctx.Err()
}

func (r *Runtime) connect(ctx context.Context) error {
	dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	conn, _, err := websocket.Dial(dialCtx, r.config.URL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + r.config.Token}, "X-Amadeus-Node": []string{r.config.NodeID}}})
	cancel()
	if err != nil {
		return err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(4 << 20)
	return r.runExecutionLink(ctx, websocketLink{conn}, r.reconnect)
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
