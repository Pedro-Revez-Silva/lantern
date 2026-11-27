package routes

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var fileOpeners = regexp.MustCompile(`\b(os\.(Open|OpenFile|ReadFile|ReadDir|DirFS|Create|Lstat|Stat|Readlink)|syscall\.(Open|Openat|Stat|Lstat)|unix\.(Open|Openat)|ioutil\.ReadFile|http\.(ServeFile|FileServer|ServeContent|Dir))\(`)

func TestMediaRoutesReachFilesOnlyThroughOpenForServing(t *testing.T) {
	files, err := filepath.Glob("recording*.go")
	if err != nil {
		t.Fatal(err)
	}
	served := 0
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		text := string(raw)
		if found := fileOpeners.FindString(text); found != "" {
			t.Errorf("%s reaches the filesystem with %s; media routes open files only through media.OpenForServing", file, found)
		}
		served += strings.Count(text, "media.OpenForServing(")
	}
	if len(files) < 3 || served == 0 {
		t.Fatalf("scanned %d media route files with %d OpenForServing calls; the scan no longer finds the media routes", len(files), served)
	}
}
