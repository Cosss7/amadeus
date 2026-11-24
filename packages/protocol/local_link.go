package protocol

import (
	"context"
	"io"
)

// LocalLink is one end of an in-process execution link.
type LocalLink struct {
	done  <-chan struct{}
	close context.CancelFunc
	read  <-chan Frame
	write chan<- Frame
}

func NewLocalLink() (*LocalLink, *LocalLink) {
	ctx, closeLink := context.WithCancel(context.Background())
	first, second := make(chan Frame), make(chan Frame)
	return &LocalLink{ctx.Done(), closeLink, first, second},
		&LocalLink{ctx.Done(), closeLink, second, first}
}

func (link *LocalLink) Read(ctx context.Context) (Frame, error) {
	select {
	case <-ctx.Done():
		return Frame{}, ctx.Err()
	case <-link.done:
		return Frame{}, io.EOF
	case frame := <-link.read:
		return frame, nil
	}
}

func (link *LocalLink) Write(ctx context.Context, frame Frame) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-link.done:
		return io.ErrClosedPipe
	case link.write <- frame:
		return nil
	}
}

// Close releases reads and writes on both endpoints.
func (link *LocalLink) Close() { link.close() }
