package project

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

func memberProject(ctx context.Context, q queryer, projectID, userID string) (Project, error) {
	return one[Project](ctx, q, selectProjectWithLocation+`
 join project_member on project_member.project_id=project.id
 where project.id=? and project_member.user_id=?`, projectID, userID)
}

func visibleProject(project Project, userID string) Project {
	if project.CreatorID != userID {
		project.Repository = ""
		project.NodeID = ""
	}
	return project
}

func (s *Service) ProjectMembers(ctx context.Context, projectID string) ([]ProjectMember, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `select account.id,account.login,account.display_name
 from project_member viewer join project_member member on member.project_id=viewer.project_id
 join user_account account on account.id=member.user_id
 where viewer.project_id=? and viewer.user_id=? order by account.login`, projectID, user.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var members []ProjectMember
	for rows.Next() {
		var member ProjectMember
		if err := rows.Scan(&member.ID, &member.Login, &member.DisplayName); err != nil {
			return nil, err
		}
		members = append(members, member)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(members) == 0 {
		return nil, problem("not_found", "记录不存在")
	}
	return members, nil
}

func (s *Service) AddProjectMember(ctx context.Context, projectID, login string) (ProjectMember, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return ProjectMember{}, err
	}
	return s.addProjectMember(ctx, projectID, login, user.ID)
}

// AdminAddProjectMember is used by the local control plane command.
func (s *Service) AdminAddProjectMember(ctx context.Context, projectID, login string) (ProjectMember, error) {
	return s.addProjectMember(ctx, projectID, login, "")
}

func (s *Service) addProjectMember(ctx context.Context, projectID, login, actorID string) (ProjectMember, error) {
	var member ProjectMember
	if err := validateProjectMemberInput(projectID, login); err != nil {
		return member, err
	}
	login = strings.ToLower(login)
	err := s.change(ctx, func(tx *sql.Tx) error {
		// Acquire the write lock before reading. Another process may be changing
		// project membership through a local administration command.
		if _, err := tx.ExecContext(ctx, `insert into project_member(project_id,user_id)
 select project.id,account.id from project join user_account account on account.login=?
 where project.id=? and (?='' or (project.creator_id=? and exists(
  select 1 from project_member where project_id=project.id and user_id=?
 )))
 on conflict(project_id,user_id) do nothing`, login, projectID, actorID, actorID, actorID); err != nil {
			return err
		}
		if actorID != "" {
			project, err := memberProject(ctx, tx, projectID, actorID)
			if err != nil {
				return err
			}
			if project.CreatorID != actorID {
				return problem("forbidden", "只有仍在项目中的创建者可以添加成员")
			}
		} else if _, err := one[Project](ctx, tx, "select body from project where id=?", projectID); err != nil {
			return err
		}
		var err error
		member, err = projectMemberAccount(ctx, tx, login)
		return err
	})
	return member, err
}

// AdminRemoveProjectMember is used by the local control plane command.
func (s *Service) AdminRemoveProjectMember(ctx context.Context, projectID, login string) (ProjectMember, error) {
	var member ProjectMember
	if err := validateProjectMemberInput(projectID, login); err != nil {
		return member, err
	}
	login = strings.ToLower(login)
	err := s.change(ctx, func(tx *sql.Tx) error {
		result, err := tx.ExecContext(ctx, `delete from project_member
 where project_id=? and user_id=(select id from user_account where login=?)`, projectID, login)
		if err != nil {
			return err
		}
		if _, err := one[Project](ctx, tx, "select body from project where id=?", projectID); err != nil {
			return err
		}
		member, err = projectMemberAccount(ctx, tx, login)
		if err != nil {
			return err
		}
		removed, err := result.RowsAffected()
		if err != nil || removed == 0 {
			return err
		}
		return revokeProjectMemberWork(ctx, tx, projectID, member.ID)
	})
	return member, err
}

func validateProjectMemberInput(projectID, login string) error {
	if strings.TrimSpace(projectID) == "" {
		return problem("invalid_argument", "项目 ID 不能为空")
	}
	if !accountLoginPattern.MatchString(login) {
		return problem("invalid_argument", "登录名只能包含英文字母、数字、下划线或连字符")
	}
	return nil
}

func projectMemberAccount(ctx context.Context, q queryer, login string) (ProjectMember, error) {
	var member ProjectMember
	err := q.QueryRowContext(ctx, "select id, login, display_name from user_account where login=?", login).
		Scan(&member.ID, &member.Login, &member.DisplayName)
	if errors.Is(err, sql.ErrNoRows) {
		return member, problem("not_found", "账号不存在")
	}
	return member, err
}
