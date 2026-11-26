package workspace

import "errors"

type PreparationError struct {
	Message string
	Cause   error
}

func (e *PreparationError) Error() string {
	if e.Cause == nil {
		return e.Message
	}
	return e.Message + ": " + e.Cause.Error()
}

func (e *PreparationError) Unwrap() error { return e.Cause }

func preparationError(message string, cause error) error {
	return &PreparationError{Message: message, Cause: cause}
}

func UserMessage(err error) string {
	var preparation *PreparationError
	if errors.As(err, &preparation) {
		return preparation.Message
	}
	return "工作区准备失败，请检查仓库和本机执行环境后重试"
}
