package routes

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

func TestCleanupPreviewResponsesAreBuiltOutsideWrites(t *testing.T) {
	for _, tt := range []struct {
		file, handler, builder string
	}{
		{"recordingcleanuppolicy.go", "previewLifecyclePolicy", "lifecyclePolicyPreview"},
		{"recordingpurgereview.go", "previewPurge", "purgeReviewItem"},
		{"recordingpurgereview.go", "previewPurgeContinuation", "purgeReviewCounts"},
		{"recordingpurgepolicy.go", "previewPurgePolicy", "purgePolicyPreview"},
		{"recordingorphanpolicy.go", "previewOrphanPolicy", "lifecyclePolicyPreview"},
		{"recordingorphanreconcile.go", "previewOrphanReconcile", "orphanReconcilePreview"},
		{"recordingorphanpurgeplan.go", "previewOrphanPurge", "orphanPurgeReviewItem"},
		{"recordingorphanpurgepolicy.go", "previewOrphanPurgePolicy", "orphanPurgePolicyPreview"},
		{"librarylifecycle.go", "previewPolicy", "lifecyclePolicyPreview"},
		{"libraryretention.go", "previewRetentionPolicy", "retentionPolicyReviewDTO"},
		{"libraryretention_review.go", "previewRetentionMove", "libraryRetentionReviewDTO"},
		{"librarypurge_policy.go", "previewLibraryPurgePolicy", "retentionObject"},
	} {
		t.Run(tt.handler, func(t *testing.T) {
			fset, body := cleanupPreviewSource(t, tt.file, tt.handler)
			cleanupPreviewWrites(body, func(call *ast.CallExpr, _ *ast.SelectorExpr) {
				callback, ok := call.Args[0].(*ast.FuncLit)
				if !ok {
					return
				}
				ast.Inspect(callback.Body, func(node ast.Node) bool {
					var expr ast.Expr
					switch n := node.(type) {
					case *ast.CallExpr:
						expr = n.Fun
					case *ast.CompositeLit:
						expr = n.Type
					}
					switch n := expr.(type) {
					case *ast.SelectorExpr:
						expr = n.Sel
					}
					if name, ok := expr.(*ast.Ident); ok && name.Name == tt.builder {
						t.Errorf("%s is built under the SQLite write lock at %s", name.Name, fset.Position(node.Pos()))
					}
					return true
				})
			})
		})
	}
}

func TestLibraryMovePreviewPruningUsesBoundRequest(t *testing.T) {
	fset, body := cleanupPreviewSource(t, "libraryretention_review.go", "previewRetentionMove")
	var checked bool
	cleanupPreviewWrites(body, func(call *ast.CallExpr, method *ast.SelectorExpr) {
		callback, ok := call.Args[0].(*ast.Ident)
		if !ok || callback.Name != "limitLibraryRetentionReviews" {
			return
		}
		checked = true
		if receiver, ok := method.X.(*ast.Ident); !ok || receiver.Name != "scoped" {
			t.Errorf("review-pruning write needs the bound manager guard at %s", fset.Position(call.Pos()))
		}
	})
	if !checked {
		t.Fatal("review pruning write was not checked")
	}
}

func cleanupPreviewSource(t *testing.T, path, handler string) (*token.FileSet, *ast.BlockStmt) {
	t.Helper()
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Name.Name == handler {
			return fset, fn.Body
		}
	}
	t.Fatalf("cannot find %s in %s", handler, path)
	return nil, nil
}

func cleanupPreviewWrites(body *ast.BlockStmt, check func(*ast.CallExpr, *ast.SelectorExpr)) {
	ast.Inspect(body, func(node ast.Node) bool {
		call, ok := node.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		method, ok := call.Fun.(*ast.SelectorExpr)
		if ok && method.Sel.Name == "Write" {
			check(call, method)
		}
		return true
	})
}
