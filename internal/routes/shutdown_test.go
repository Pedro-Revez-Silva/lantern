package routes

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
)

func TestProductionTasksUseTrackedGoroutines(t *testing.T) {
	files := token.NewFileSet()
	for _, dir := range []string{".", "../api", "../vod", "../mediaproc"} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if name := entry.Name(); !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
				continue
			}
			file, err := parser.ParseFile(files, filepath.Join(dir, entry.Name()), nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			ast.Inspect(file, func(node ast.Node) bool {
				if statement, ok := node.(*ast.GoStmt); ok {
					t.Errorf("%s starts a goroutine outside task tracking", files.Position(statement.Pos()))
				}
				if dir == "." && strings.HasPrefix(entry.Name(), "vod") {
					if call, ok := node.(*ast.CallExpr); ok {
						if selector, ok := call.Fun.(*ast.SelectorExpr); ok && selector.Sel.Name == "AfterFunc" {
							t.Errorf("%s starts a callback outside task tracking", files.Position(call.Pos()))
						}
					}
				}
				return true
			})
		}
	}
}

func TestKernelCloseStopsARenewingClaimAndAnIdleRecordingViewer(t *testing.T) {
	f := recordingFixture(t)
	viewer := openRecordingViewer(t, f)
	claim, err := f.kernel.AcquireClaim(t.Context(), "playback", []api.ClaimResource{api.RecordingScope("another-recording")})
	if err != nil {
		t.Fatal(err)
	}
	if viewer == "" {
		t.Fatal("viewer did not open")
	}
	var count int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM media_claims").Scan(&count); err != nil || count != 2 {
		t.Fatalf("before Close: %d claims (%v)", count, err)
	}
	f.kernel.Close()
	if !claim.Lost() {
		t.Error("the underlying claim was still live after Close")
	}
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM media_claims").Scan(&count); err != nil || count != 0 {
		t.Fatalf("after Close: %d claims (%v)", count, err)
	}
}

func TestKernelCloseRetainsAClaimWithUnsettledIO(t *testing.T) {
	f := recordingFixture(t)
	claim, err := f.kernel.AcquireIOClaim(t.Context(), "playback", []api.ClaimResource{api.ArchiveScope()})
	if err != nil {
		t.Fatal(err)
	}
	f.kernel.Close()
	if !claim.Lost() || claim.Release() {
		t.Fatal("shutdown must stop renewals and leave unsettled protection in SQLite")
	}
	var count int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM media_claims").Scan(&count); err != nil || count != 1 {
		t.Fatalf("after Close: %d claims (%v)", count, err)
	}
}
