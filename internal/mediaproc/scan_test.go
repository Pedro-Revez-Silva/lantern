package mediaproc

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
)

const runnerPackage = "lantern/internal/mediaproc"

var importersOfExec = map[string]string{
	runnerPackage:      "the media process runner",
	"modernc.org/libc": "the C library of the pure-Go SQLite build",
}

var processStarters = map[string][]string{
	"os":                    {"StartProcess"},
	"syscall":               {"ForkExec", "StartProcess", "Exec", "RawSyscall", "Syscall", "RawSyscall6", "Syscall6"},
	"golang.org/x/sys/unix": {"Exec", "RawSyscall", "Syscall", "RawSyscall6", "Syscall6"},
}

type listed struct {
	ImportPath string
	Dir        string
	GoFiles    []string
	Imports    []string
	Standard   bool
	Module     *struct{ Path string }
}

func reachableFromLanternd(t *testing.T) []listed {
	t.Helper()
	command := exec.Command(filepath.Join(runtime.GOROOT(), "bin", "go"), "list", "-deps", "-json", "lantern/cmd/lanternd")
	command.Dir = "../.."
	out, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(out)
	var packages []listed
	for {
		var p listed
		if err := decoder.Decode(&p); err == io.EOF {
			break
		} else if err != nil {
			t.Fatal(err)
		}
		packages = append(packages, p)
	}
	if err := command.Wait(); err != nil {
		t.Fatal(err)
	}
	return packages
}

func TestOnlyTheRunnerStartsProcessesAnywhereLanterndReaches(t *testing.T) {
	packages := reachableFromLanternd(t)
	module := 0
	for _, p := range packages {
		for _, imported := range p.Imports {
			if imported == "os/exec" && p.ImportPath != "os/exec" {
				if _, allowed := importersOfExec[p.ImportPath]; !allowed {
					t.Errorf("%s imports os/exec; only %s may start processes", p.ImportPath, runnerPackage)
				}
			}
		}
		if p.Module == nil || p.Module.Path != "lantern" {
			continue
		}
		module++
		for _, name := range p.GoFiles {
			checkFile(t, p.ImportPath, filepath.Join(p.Dir, name))
		}
	}
	if module < 15 {
		t.Fatalf("only %d module packages are reachable from lanternd", module)
	}
}

func checkFile(t *testing.T, pkg, path string) {
	t.Helper()
	file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	if pkg == runnerPackage {
		return
	}
	names := map[string]string{}
	for _, spec := range file.Imports {
		imported, _ := strconv.Unquote(spec.Path.Value)
		if _, watched := processStarters[imported]; !watched {
			continue
		}
		name := filepath.Base(imported)
		if spec.Name != nil {
			name = spec.Name.Name
		}
		if name == "." {
			t.Errorf("%s dot-imports %s, which hides process starts from this check", path, imported)
			continue
		}
		names[name] = imported
	}
	ast.Inspect(file, func(node ast.Node) bool {
		selector, ok := node.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		ident, ok := selector.X.(*ast.Ident)
		if !ok {
			return true
		}
		imported, ok := names[ident.Name]
		if !ok {
			return true
		}
		for _, banned := range processStarters[imported] {
			if selector.Sel.Name == banned {
				t.Errorf("%s calls %s.%s; only %s may start processes", path, imported, banned, runnerPackage)
			}
		}
		return true
	})
}
