package protocol

import "context"

// Link carries complete execution frames between the scheduler and runtime.
// A link supports concurrent reads and writes. A write relinquishes the frame
// bytes to the link until it returns, or to the receiver after it succeeds.
type Link interface {
	Read(context.Context) ([]byte, error)
	Write(context.Context, []byte) error
}
