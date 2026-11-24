package project

import "context"

type userContextKey struct{}

// WithUser carries an identity already verified by the control plane.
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
