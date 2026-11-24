package project

import "context"

func memberProject(ctx context.Context, q queryer, projectID, userID string) (Project, error) {
	return one[Project](ctx, q, `select project.body from project
 join project_member on project_member.project_id=project.id
 where project.id=? and project_member.user_id=?`, projectID, userID)
}
