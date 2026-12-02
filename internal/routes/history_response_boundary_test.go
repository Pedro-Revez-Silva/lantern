package routes

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

func TestHistoryImportConstructsResponsesAfterCommit(t *testing.T) {
	files := token.NewFileSet()
	source, err := parser.ParseFile(files, "historyimportstore.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, declaration := range source.Decls {
		handler, ok := declaration.(*ast.FuncDecl)
		if !ok {
			continue
		}
		ast.Inspect(handler.Body, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok || len(call.Args) == 0 {
				return true
			}
			var name string
			switch method := call.Fun.(type) {
			case *ast.SelectorExpr:
				name = method.Sel.Name
			case *ast.Ident:
				name = method.Name
			}
			if name != "Write" && name != "historyWritePreview" {
				return true
			}
			work, ok := call.Args[len(call.Args)-1].(*ast.FuncLit)
			if !ok {
				return true
			}
			ast.Inspect(work.Body, func(node ast.Node) bool {
				if _, deferred := node.(*ast.FuncLit); deferred {
					return false
				}
				called, ok := node.(*ast.CallExpr)
				if !ok {
					return true
				}
				build, ok := called.Fun.(*ast.Ident)
				if !ok {
					return true
				}
				switch build.Name {
				case "historyDTO", "historyCommittedDTO", "historyReceipt":
					t.Errorf("%s %s constructs the response before the write transaction ends", files.Position(build.Pos()), handler.Name.Name)
				}
				return true
			})
			return false
		})
	}
}
