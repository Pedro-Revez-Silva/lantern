package media

import (
	"os"
	"path/filepath"
	"testing"
)

func TestALinkTargetThatIsNotUTF8ResolvesAsNodeDecodesIt(t *testing.T) {
	root := t.TempDir()
	raw := "film\xff.mp4"
	if err := os.WriteFile(filepath.Join(root, raw), []byte("video"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(raw, filepath.Join(root, "link.mp4")); err != nil {
		t.Fatal(err)
	}
	if resolved, err := Realpath(filepath.Join(root, "link.mp4")); err == nil {
		t.Fatalf("resolved to %q; Node's realpathSync decodes the target as UTF-8 and fails with ENOENT", resolved)
	}
	decoded := "film�.mp4"
	if err := os.WriteFile(filepath.Join(root, decoded), []byte("video"), 0o644); err != nil {
		t.Fatal(err)
	}
	resolved, err := Realpath(filepath.Join(root, "link.mp4"))
	if err != nil || filepath.Base(resolved) != decoded {
		t.Fatalf("with the decoded name present: %q, %v", resolved, err)
	}
}
