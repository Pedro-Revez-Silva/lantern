package routes

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/frontdoor"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

func TestCountedRegistrationAgainstProductionNodeAtWindowBoundary(t *testing.T) {
	tree := os.Getenv("LANTERN_TEST_NODE_TREE")
	if tree == "" {
		t.Skip("set LANTERN_TEST_NODE_TREE to a fresh production build from git archive HEAD")
	}
	version, err := exec.Command("node", "--version").Output()
	if err != nil || strings.TrimSpace(string(version)) != "v24.22.3" {
		t.Fatalf("Node 24.22.3 is required, got %q (%v)", version, err)
	}
	const secret = "0123456789abcdef0123456789abcdef"
	scratch := t.TempDir()
	db := filepath.Join(scratch, "lantern.sqlite")
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	node := exec.CommandContext(ctx, "node", "scripts/serve.mjs")
	node.Dir = tree
	node.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + scratch,
		"TMPDIR=" + scratch,
		"HOST=127.0.0.1",
		"PORT=0",
		"LANTERN_DB=" + db,
		"LANTERN_ALLOW_SIGNUP=true",
		"LANTERN_DEMO=false",
		"LANTERN_INTERNAL_PROXY_SECRET=" + secret,
		"LANTERN_JELLYFIN_COMPAT=off",
	}
	output, err := node.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	node.Stderr = os.Stderr
	if err := node.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = node.Process.Signal(os.Interrupt)
		_ = node.Wait()
	}()
	log := bufio.NewScanner(output)
	const listening = "Lantern is running at "
	var upstream *url.URL
	for log.Scan() {
		if address, ok := strings.CutPrefix(log.Text(), listening); ok {
			upstream, err = url.Parse(address)
			if err != nil {
				t.Fatal(err)
			}
			break
		}
	}
	if upstream == nil || upstream.Hostname() != "127.0.0.1" {
		t.Fatalf("Node did not announce a loopback listener: %v", log.Err())
	}
	go func() { _, _ = io.Copy(io.Discard, output) }()

	client := &http.Client{Timeout: 10 * time.Second}
	t.Cleanup(client.CloseIdleConnections)
	register := func(server, username string) (int, string) {
		t.Helper()
		body := strings.NewReader(`{"username":"` + username + `","password":"fixture password","name":"Fixture"}`)
		r, err := http.NewRequestWithContext(ctx, http.MethodPost, server+"/api/auth/register", body)
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Lantern-Request", "1")
		response, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		payload, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, string(payload)
	}

	const deferred = "\U00016D67\U00016D67x"
	if status, body := register(upstream.String(), deferred); status != 200 {
		t.Fatalf("seed registration through Node: %d %s", status, body)
	}
	database, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	start := time.Now()
	var elapsed atomic.Int64
	kernel := api.NewKernel(api.Options{
		Store: database,
		Clock: func() time.Time { return start.Add(time.Duration(elapsed.Load())) },
	})
	defer kernel.Close()
	router, disabled, err := api.NewRouter(ctx, kernel, All(nodeenv.Options{AllowSignup: true}), api.Selection{Groups: []string{"sign-in"}})
	if err != nil || len(disabled) != 0 {
		t.Fatalf("enable sign-in: %v, disabled groups: %+v", err, disabled)
	}
	front := httptest.NewServer(frontdoor.New(frontdoor.Options{
		Config: config.Config{Upstream: upstream, InternalProxySecret: secret, MaxBodyBytes: 1 << 20},
		Native: router,
	}))
	defer front.Close()

	if status, body := register(front.URL, "native"); status != 200 {
		t.Fatalf("native registration: %d %s", status, body)
	}
	elapsed.Store(int64(10 * time.Second))
	for range 9 {
		status, body := register(front.URL, deferred)
		expect(t, status, body, http.StatusConflict, `{"error":"That username already exists."}`)
	}
	elapsed.Store(int64(time.Minute))
	status, body := register(front.URL, deferred)
	expect(t, status, body, http.StatusTooManyRequests, `{"error":"Too many attempts. Please try again in a minute."}`)
	elapsed.Store(int64(time.Minute + time.Millisecond))
	status, body = register(front.URL, deferred)
	expect(t, status, body, http.StatusConflict, `{"error":"That username already exists."}`)
}
