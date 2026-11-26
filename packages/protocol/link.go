package protocol

import (
	"context"
	"reflect"
)

// NewFrame validates a local message and represents it as a pointer, like a
// frame read from storage. Mutable message fields remain owned by the caller
// until the frame is successfully handed to a link.
func NewFrame(id string, message Message) (Frame, error) {
	if err := validateFrame(id, message); err != nil {
		return Frame{}, err
	}
	value := reflect.ValueOf(message)
	if value.Kind() != reflect.Pointer {
		pointer := reflect.New(value.Type())
		pointer.Elem().Set(value)
		message = pointer.Interface().(Message)
	}
	return Frame{ID: id, Message: message}, nil
}

// Link carries complete execution frames between the scheduler and executor.
// A link supports concurrent reads and writes. Pass a frame from NewFrame or
// Decode. A successful write transfers ownership of the frame and its mutable
// fields to the receiver.
type Link interface {
	Read(context.Context) (Frame, error)
	Write(context.Context, Frame) error
}
