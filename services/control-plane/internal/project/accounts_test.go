package project

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestProvisionAccountsInRunningStore(t *testing.T) {
	ctx := context.Background()
	filename := filepath.Join(t.TempDir(), "control.db")
	running, err := Open(filename)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { running.Close() })
	admin, err := Open(filename)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close() })
	alice, err := admin.CreateAccount(ctx, "Alice", "同一个显示名")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := admin.CreateAccount(ctx, "bob", alice.DisplayName)
	if err != nil {
		t.Fatal(err)
	}
	if alice.Login != "alice" || alice.ID == "" || bob.ID == "" || alice.ID == bob.ID || alice.Password == "" || bob.Password == "" {
		t.Fatal("account creation did not assign independent identities and credentials")
	}
	for _, attempt := range []struct {
		login string
		name  string
		code  string
	}{
		{"invalid name", "Valid", "invalid_argument"},
		{"empty", " \t", "invalid_argument"},
		{"ALICE", "Replacement", "conflict"},
	} {
		result, err := admin.CreateAccount(ctx, attempt.login, attempt.name)
		var failure *Error
		if result != (CreatedAccount{}) || !errors.As(err, &failure) || failure.Code != attempt.code {
			t.Fatalf("provision %q returned %v, want %s with no credentials", attempt.login, err, attempt.code)
		}
	}
	for _, attempt := range []struct{ login, password string }{
		{"alice", "incorrect"},
		{"missing", alice.Password},
		{"empty", alice.Password},
	} {
		user, err := running.AuthenticateAccount(ctx, attempt.login, attempt.password)
		if user != (User{}) || !errors.Is(err, ErrInvalidCredentials) {
			t.Fatalf("authenticate %q returned %v, want invalid credentials", attempt.login, err)
		}
	}
	user, err := running.AuthenticateAccount(ctx, "ALICE", alice.Password)
	if err != nil || user != alice.User {
		t.Fatalf("authenticate Alice: %v, %v", user, err)
	}
	user, err = running.UserByID(ctx, bob.ID)
	if err != nil || user != bob.User {
		t.Fatalf("read Bob profile: %v, %v", user, err)
	}

	readVerifier := func(account CreatedAccount) []byte {
		t.Helper()
		var salt, hash []byte
		if err := running.db.QueryRowContext(ctx, "select password_salt,password_hash from user_account where id=?", account.ID).Scan(&salt, &hash); err != nil {
			t.Fatal(err)
		}
		if len(salt) != accountPasswordSaltLength || len(hash) != accountPasswordHashLength || bytes.Equal(hash, []byte(account.Password)) {
			t.Fatal("the account must store a salted verifier")
		}
		return salt
	}
	if bytes.Equal(readVerifier(alice), readVerifier(bob)) {
		t.Fatal("two accounts received the same salt")
	}
}
