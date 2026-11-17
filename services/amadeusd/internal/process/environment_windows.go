//go:build windows

package process

import (
	"fmt"
	"strconv"
	"strings"

	"golang.org/x/sys/windows"
)

// CheckExecutionIdentity diagnoses an inherited Low executable label before tools
// encounter unrelated-looking cache and MSYS2 access errors. It does not change
// the token or the image's integrity label.
func CheckExecutionIdentity() error {
	token, err := windows.OpenCurrentProcessToken()
	if err != nil {
		return fmt.Errorf("query Windows execution token: %w", err)
	}
	defer token.Close()
	groups, err := token.GetTokenGroups()
	if err != nil {
		return fmt.Errorf("query Windows execution integrity: %w", err)
	}
	for _, group := range groups.AllGroups() {
		if group.Attributes&windows.SE_GROUP_INTEGRITY == 0 {
			continue
		}
		sid := group.Sid.String()
		rid, err := strconv.ParseUint(strings.TrimPrefix(sid, "S-1-16-"), 10, 32)
		if err != nil {
			return fmt.Errorf("read Windows integrity SID %s: %w", sid, err)
		}
		if rid < 8192 {
			return fmt.Errorf("Windows Low execution integrity (%s): the executable may have inherited the repository's Low label; start with amadeus up from a normal user terminal", sid)
		}
		return nil
	}
	return fmt.Errorf("Windows execution integrity SID is missing")
}
