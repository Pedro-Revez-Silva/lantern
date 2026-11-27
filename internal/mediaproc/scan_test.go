package mediaproc

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

var processStarters = map[string][]string{
	"os/exec":               nil,
	"os":                    {"StartProcess"},
	"syscall":               {"ForkExec", "StartProcess", "Exec", "RawSyscall", "Syscall", "RawSyscall6", "Syscall6"},
	"golang.org/x/sys/unix": {"Exec", "RawSyscall", "Syscall", "RawSyscall6", "Syscall6"},
}

func TestOnlyTheRunnerStartsProcesses(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	checked := 0
	err = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		relative, _ := filepath.Rel(root, path)
		if entry.IsDir() {
			if relative != "." && !strings.HasPrefix(relative, "internal") && !strings.HasPrefix(relative, "cmd") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		parsed, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly|parser.ParseComments)
		if err != nil {
			return err
		}
		full, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			return err
		}
		checked++
		inRunner := strings.HasPrefix(relative, filepath.Join("internal", "mediaproc"))
		testSupport := strings.HasPrefix(relative, filepath.Join("internal", "store", "storetest"))
		names := map[string]string{}
		for _, spec := range parsed.Imports {
			imported, _ := strconv.Unquote(spec.Path.Value)
			if imported == "lantern/internal/store/storetest" || strings.HasPrefix(imported, "lantern/internal/store/storetest/") {
				if !testSupport {
					t.Errorf("%s: production code imports the test support package %s", relative, imported)
				}
			}
			if _, watched := processStarters[imported]; !watched {
				continue
			}
			name := filepath.Base(imported)
			if spec.Name != nil {
				name = spec.Name.Name
			}
			names[name] = imported
			if processStarters[imported] == nil && !inRunner && !testSupport {
				t.Errorf("%s imports %s; only internal/mediaproc starts processes", relative, imported)
			}
		}
		ast.Inspect(full, func(node ast.Node) bool {
			call, ok := node.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			pkg, ok := call.X.(*ast.Ident)
			if !ok {
				return true
			}
			imported, ok := names[pkg.Name]
			if !ok {
				return true
			}
			for _, banned := range processStarters[imported] {
				if call.Sel.Name == banned && !inRunner && !testSupport {
					t.Errorf("%s calls %s.%s; only internal/mediaproc starts processes", relative, imported, banned)
				}
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if checked < 100 {
		t.Fatalf("only %d Go files were scanned", checked)
	}
}
