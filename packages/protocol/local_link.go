package protocol

import (
	"context"
	"io"
)

// LocalLink is one end of an in-process execution link.
type LocalLink struct {
	done  <-chan struct{}
	close context.CancelFunc
	read  <-chan []byte
	write chan<- []byte
}

func NewLocalLink() (*LocalLink, *LocalLink) {
	ctx, closeLink := context.WithCancel(context.Background())
	first, second := make(chan []byte), make(chan []byte)
	return &LocalLink{ctx.Done(), closeLink, first, second},
		&LocalLink{ctx.Done(), closeLink, second, first}
}

func (link *LocalLink) Read(ctx context.Context) ([]byte, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-link.done:
		return nil, io.EOF
	case data := <-link.read:
		return data, nil
	}
}

func (link *LocalLink) Write(ctx context.Context, data []byte) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-link.done:
		return io.ErrClosedPipe
	case link.write <- data:
		return nil
	}
}

// Close releases reads and writes on both endpoints.
func (link *LocalLink) Close() { link.close() }
