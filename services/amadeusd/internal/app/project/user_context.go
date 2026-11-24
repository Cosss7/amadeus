package project

import "context"

type userContextKey struct{}

// WithUser sets the caller identity for project operations.
func WithUser(ctx context.Context, user User) context.Context {
	return context.WithValue(ctx, userContextKey{}, user)
}

func requestUser(ctx context.Context) (User, error) {
	user, _ := ctx.Value(userContextKey{}).(User)
	if user.ID == "" {
		return User{}, problem("unauthorized", "请先登录")
	}
	return user, nil
}
