package project

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"errors"
	"regexp"
	"strings"

	"golang.org/x/crypto/argon2"
)

const (
	accountPasswordMemory      uint32 = 19 * 1024
	accountPasswordIterations  uint32 = 2
	accountPasswordParallelism uint8  = 1
	accountPasswordSaltLength         = 16
	accountPasswordHashLength         = 32
)

var accountLoginPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
var ErrInvalidCredentials = errors.New("invalid credentials")

type User struct {
	ID          string `json:"userId"`
	DisplayName string `json:"displayName"`
}

type CreatedAccount struct {
	User
	Login    string `json:"login"`
	Password string `json:"password"`
}

func (s *Service) CreateAccount(ctx context.Context, login, displayName string) (CreatedAccount, error) {
	if !accountLoginPattern.MatchString(login) {
		return CreatedAccount{}, problem("invalid_argument", "登录名只能包含英文字母、数字、下划线或连字符")
	}
	displayName = strings.TrimSpace(displayName)
	if displayName == "" {
		return CreatedAccount{}, problem("invalid_argument", "显示名不能为空")
	}
	login = strings.ToLower(login)
	user := User{ID: id("user"), DisplayName: displayName}
	password := rand.Text()
	salt := make([]byte, accountPasswordSaltLength)
	if _, err := rand.Read(salt); err != nil {
		return CreatedAccount{}, err
	}
	hash := argon2.IDKey([]byte(password), salt, accountPasswordIterations, accountPasswordMemory, accountPasswordParallelism, accountPasswordHashLength)
	result, err := s.db.ExecContext(ctx, `insert into user_account
 (id,login,display_name,password_salt,password_hash,password_memory,password_iterations,password_parallelism)
 values(?,?,?,?,?,?,?,?) on conflict(login) do nothing`, user.ID, login, user.DisplayName,
		salt, hash, accountPasswordMemory, accountPasswordIterations, accountPasswordParallelism)
	if err != nil {
		return CreatedAccount{}, err
	}
	inserted, err := result.RowsAffected()
	if err != nil {
		return CreatedAccount{}, err
	}
	if inserted == 0 {
		return CreatedAccount{}, problem("conflict", "登录名已存在")
	}
	return CreatedAccount{User: user, Login: login, Password: password}, nil
}

func (s *Service) AuthenticateAccount(ctx context.Context, login, password string) (User, error) {
	if !accountLoginPattern.MatchString(login) {
		return User{}, ErrInvalidCredentials
	}
	var user User
	// Use the same amount of password hashing work for an unknown account.
	salt := make([]byte, accountPasswordSaltLength)
	want := make([]byte, accountPasswordHashLength)
	memory, iterations, parallelism := accountPasswordMemory, accountPasswordIterations, accountPasswordParallelism
	err := s.db.QueryRowContext(ctx, `select id,display_name,password_salt,password_hash,
 password_memory,password_iterations,password_parallelism from user_account where login=?`, strings.ToLower(login)).Scan(
		&user.ID, &user.DisplayName, &salt, &want, &memory, &iterations, &parallelism)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return User{}, err
	}
	got := argon2.IDKey([]byte(password), salt, iterations, memory, parallelism, accountPasswordHashLength)
	if subtle.ConstantTimeCompare(got, want) != 1 || err != nil {
		return User{}, ErrInvalidCredentials
	}
	return user, nil
}

func (s *Service) UserByID(ctx context.Context, userID string) (User, error) {
	var user User
	err := s.db.QueryRowContext(ctx, "select id,display_name from user_account where id=?", userID).Scan(&user.ID, &user.DisplayName)
	return user, err
}
