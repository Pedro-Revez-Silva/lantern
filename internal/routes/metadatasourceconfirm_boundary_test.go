package routes

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

func TestMetadataConfirmationReplayDecodesItsResponseAfterCommit(t *testing.T) {
	files := token.NewFileSet()
	source, err := parser.ParseFile(files, "metadatasourceconfirm.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, declaration := range source.Decls {
		handler, ok := declaration.(*ast.FuncDecl)
		if !ok || handler.Name.Name != "metadataSourceConfirm" {
			continue
		}
		writes := 0
		ast.Inspect(handler.Body, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok || len(call.Args) != 1 {
				return true
			}
			method, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || method.Sel.Name != "Write" {
				return true
			}
			writes++
			ast.Inspect(call.Args[0], func(node ast.Node) bool {
				called, ok := node.(*ast.CallExpr)
				if ok {
					if name, ok := called.Fun.(*ast.Ident); ok && name.Name == "metadataReviewReplay" {
						t.Errorf("%s decodes the receipt and constructs the replay response before the write transaction ends", files.Position(name.Pos()))
					}
				}
				return true
			})
			return false
		})
		if writes == 0 {
			t.Fatal("confirmation handler no longer uses Request.Write")
		}
		return
	}
	t.Fatal("source review confirmation handler was not found")
}
