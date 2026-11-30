package main

import (
	"bytes"
	"crypto/rand"
	"net/http"
	"os"
	"strings"
	"testing"

	"lantern/internal/config"
	"lantern/internal/store/storetest"
	"log/slog"
	"net/http/httptest"
)

func TestOperatorPasswordRecoveryRevokesGrantsAndSupportsNativeLogin(t *testing.T) {
	cfg := backgroundTVConfig(t, "sign-in")
	cfg.NativeRoutes = config.NativeRoutes{Groups: []string{"sign-in"}}
	t.Setenv("LANTERN_DEMO", "false")
	t.Setenv("LANTERN_JELLYFIN_COMPAT", "false")
	raw := storetest.Raw(t, cfg.Database)
	storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password) VALUES ('house','owner','Owner','')")
	storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('person','house','Person','amber',1)")
	storetest.Exec(t, raw, "INSERT INTO devices (token,active_profile_id,expires_at) VALUES ('device','person',9999999999999)")
	storetest.Exec(t, raw, "INSERT INTO device_accounts VALUES ('device','house')")
	storetest.Exec(t, raw, "INSERT INTO account_sessions (id,device_token,account_id,label,created_at,last_seen_at,expires_at) VALUES ('grant','device','house','Fixture',1,1,9999999999999)")

	password := rand.Text()
	runReset := func(input string) (string, error) {
		t.Helper()
		in, write, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer in.Close()
		if _, err := write.WriteString(input); err != nil {
			write.Close()
			t.Fatal(err)
		}
		write.Close()
		var output bytes.Buffer
		err = resetPassword(t.Context(), []string{"--username", " ＯＷＮＥＲ "}, cfg.Database, in, &output)
		return output.String(), err
	}
	if _, err := runReset(password + "\n" + rand.Text() + "\n"); err == nil || err.Error() != "Passwords do not match." {
		t.Fatal(err)
	}
	out, err := runReset(password + "\r\n" + password + "\r\n")
	if err != nil || !strings.Contains(out, "Password updated.") || strings.Contains(out, password) {
		t.Fatal("recovery output was unexpected", err)
	}
	var revoked bool
	if err := raw.QueryRow(`SELECT (SELECT count(*) FROM account_sessions)=0
		AND (SELECT active_profile_id IS NULL FROM devices WHERE token='device')
		AND EXISTS(SELECT 1 FROM identity_events WHERE account_id='house' AND actor_id IS NULL AND kind='operator-password-reset')`).Scan(&revoked); err != nil || !revoked {
		t.Fatal("missing grant revocation or recovery audit:", err)
	}
	native, closeNative, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer closeNative()
	req := httptest.NewRequest("POST", "/api/auth/login", strings.NewReader(`{"username":"owner","password":"`+password+`"}`))
	req.Header.Set("X-Lantern-Request", "1")
	req.Header.Set("Content-Type", "application/json")
	handler, ok := native.Claim(req)
	if !ok {
		t.Fatal("native login was unavailable")
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, req)
	if response.Code != http.StatusOK || !strings.Contains(response.Header().Get("Set-Cookie"), "lantern_device") {
		t.Fatalf("native login returned %d", response.Code)
	}
}

func TestOperatorEnvironmentReadsQuotedPaths(t *testing.T) {
	values := parseOperatorEnv("export LANTERN_DB=\"/var/a # b.sqlite\" # comment\nLANTERN_RECORDINGS_ROOT='/var/c'\nOTHER=plain # rest\n")
	if values["LANTERN_DB"] != "/var/a # b.sqlite" || values["LANTERN_RECORDINGS_ROOT"] != "/var/c" || values["OTHER"] != "plain" {
		t.Fatal("paths were not parsed")
	}
}
