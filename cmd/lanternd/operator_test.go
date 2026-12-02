package main

import (
	"bytes"
	"crypto/rand"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/config"
	"lantern/internal/operations"
	"lantern/internal/store/storetest"
	"log/slog"
	"net/http/httptest"
)

func TestOperatorArchiveRefusalsReportTheActualProblem(t *testing.T) {
	root := t.TempDir()
	t.Chdir(root)
	t.Setenv("LANTERN_DB", "")
	t.Setenv("LANTERN_RECORDINGS_ROOT", "")
	database := storetest.NewDatabase(t)
	raw := storetest.Raw(t, database)
	const identity = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	storetest.Exec(t, raw, "INSERT INTO settings (key,value) VALUES ('recording_storage_id',?)", identity)
	recordings := filepath.Join(root, "recordings")
	for _, directory := range []string{"assets", "staging"} {
		if err := os.MkdirAll(filepath.Join(recordings, directory), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	marker := filepath.Join(recordings, ".owner")
	const owner = `{"format":"lantern-recordings-v1","id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`
	if err := os.WriteFile(marker, []byte(owner), 0o600); err != nil {
		t.Fatal(err)
	}
	backup := filepath.Join(root, "backup")
	if _, err := operations.CreateBackup(t.Context(), database, recordings, backup); err != nil {
		t.Fatal(err)
	}

	missing := filepath.Join(root, "absent")
	quarantine := filepath.Join(root, "quarantine")
	existing := filepath.Join(root, "existing")
	if err := os.Mkdir(existing, 0o700); err != nil {
		t.Fatal(err)
	}
	const invalidJSON = "Expected property name or '}' in JSON at position 1 (line 1 column 2)"
	for _, test := range []struct {
		name, marker, message string
		args                  []string
	}{
		{"repair malformed marker", "{", invalidJSON, []string{"repair", "--source", backup}},
		{"recover malformed marker", "{", invalidJSON, []string{"recover", "--source", backup, "--quarantine", quarantine}},
		{"inspect null marker", "null", "Cannot read properties of null (reading 'format')", []string{"inspect"}},
		{"repair mismatched marker", strings.Replace(owner, identity, strings.Repeat("b", 32), 1),
			"The archive does not belong to this database.", []string{"repair", "--source", backup}},
		{"repair missing database", owner, "unable to open database file", []string{"repair", "--source", backup, "--database", missing}},
		{"recover missing database", owner, "unable to open database file",
			[]string{"recover", "--source", backup, "--quarantine", quarantine, "--database", missing}},
		{"backup missing database", owner, "unable to open database file", []string{"backup", "--destination", quarantine, "--database", missing}},
		{"verify missing backup", owner, "ENOENT: no such file or directory, open '" + filepath.Join(missing, "manifest.json") + "'",
			[]string{"verify", "--source", missing}},
		{"restore verifies source before refusing an existing destination", owner, "ENOENT: no such file or directory, open '" + filepath.Join(missing, "manifest.json") + "'",
			[]string{"restore", "--source", missing, "--destination", existing}},
		{"restore existing destination", owner, "EEXIST: file already exists, mkdir '" + existing + "'",
			[]string{"restore", "--source", backup, "--destination", existing}},
		{"status directory database", owner, "disk I/O error", []string{"status", "--database", recordings}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := os.WriteFile(marker, []byte(test.marker), 0o600); err != nil {
				t.Fatal(err)
			}
			args := append([]string{"ops", "--database", database, "--recordings", recordings}, test.args...)
			var out, problems bytes.Buffer
			code, handled := commandLine(args, &out, &problems)
			if !handled || code != 1 || out.Len() != 0 || problems.String() != test.message+"\n" {
				t.Fatalf("exit %d, handled %v, stdout %q, stderr %q, want %q", code, handled, out.String(), problems.String(), test.message)
			}
			if data, err := os.ReadFile(marker); err != nil || string(data) != test.marker {
				t.Fatalf("changed owner marker: %q, %v", data, err)
			}
			if _, err := os.Stat(quarantine); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("created a destination on refusal: %v", err)
			}
		})
	}

	storetest.Exec(t, raw, "UPDATE settings SET value='invalid' WHERE key='recording_storage_id'")
	for _, test := range []struct {
		args    []string
		code    int
		message string
	}{
		{nil, 0, ""},
		{[]string{"--source", missing}, 1, "ENOENT: no such file or directory, open '" + filepath.Join(missing, "manifest.json") + "'\n"},
	} {
		var out, problems bytes.Buffer
		code, handled := commandLine(append([]string{"ops", "status", "--database", database}, test.args...), &out, &problems)
		if !handled || code != test.code || problems.String() != test.message {
			t.Fatalf("status %v: exit %d, handled %v, stdout %q, stderr %q, want %d and %q",
				test.args, code, handled, out.String(), problems.String(), test.code, test.message)
		}
	}
}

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

func TestOperatorAssetFlagWithoutCommandIsRefused(t *testing.T) {
	t.Chdir(t.TempDir())
	var out, problems bytes.Buffer
	code, handled := commandLine([]string{"ops", "--asset", strings.Repeat("a", 64)}, &out, &problems)
	if !handled || code != 1 || out.Len() != 0 || problems.String() != "--asset is only used by inspect-orphans.\n" {
		t.Fatalf("exit %d, handled %v, stdout %q, stderr %q", code, handled, out.String(), problems.String())
	}
}

func TestOperatorFormatsUnknownShortFlagLikeNode(t *testing.T) {
	_, _, err := parseOperatorArgs([]string{"-😀"})
	const want = `Unknown option '-�'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "-\ud83d"`
	if err == nil || err.Error() != want {
		t.Fatalf("diagnostic = %v, want %q", err, want)
	}
}
