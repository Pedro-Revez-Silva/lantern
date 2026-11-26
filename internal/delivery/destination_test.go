package delivery

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"os"
	"testing"
)

func corpusFiles() []string {
	files := []string{"testdata/urls.json.gz"}
	if extra := os.Getenv("LANTERN_URL_CORPUS"); extra != "" {
		files = append(files, extra)
	}
	return files
}

func TestDestinationsInsideTheSubsetSerializeExactlyAsNode(t *testing.T) {
	for _, path := range corpusFiles() {
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		reader, err := gzip.NewReader(file)
		if err != nil {
			t.Fatal(err)
		}
		scanner := bufio.NewScanner(reader)
		scanner.Buffer(make([]byte, 1<<20), 1<<20)
		total, inside, failures := 0, 0, 0
		for scanner.Scan() {
			var c [2]*string
			if err := json.Unmarshal(scanner.Bytes(), &c); err != nil {
				t.Fatal(err)
			}
			total++
			d, ok := ParseDestination(*c[0])
			if !ok {
				continue
			}
			inside++
			if c[1] == nil || d.Href() != *c[1] {
				failures++
				if failures <= 20 {
					node := "invalid"
					if c[1] != nil {
						node = *c[1]
					}
					t.Errorf("%q: Go serializes %q, Node gives %s", *c[0], d.Href(), node)
				}
			}
		}
		file.Close()
		if err := scanner.Err(); err != nil {
			t.Fatal(err)
		}
		t.Logf("%s: %d cases, %d inside the subset, %d outside, %d differ", path, total, inside, total-inside, failures)
		if inside < total/4 {
			t.Errorf("%s: only %d of %d cases fall inside the subset; the corpus no longer exercises it", path, inside, total)
		}
	}
}

func TestTheSubsetKeepsTheFormsOperatorsUseAndRefusesTheRest(t *testing.T) {
	for raw, href := range map[string]string{
		"https://xn--bcher-kva.example/hook":   "https://xn--bcher-kva.example/hook",
		"https://XN--BCHER-KVA.Example:443/a":  "https://xn--bcher-kva.example/a",
		"https://[1:0:0:2:0:0:0:3]:8443/x?y=1": "https://[1:0:0:2::3]:8443/x?y=1",
		"https://192.168.1.20:0443":            "https://192.168.1.20/",
		"https://ntfy.home.lan/alerts":         "https://ntfy.home.lan/alerts",
	} {
		if d, ok := ParseDestination(raw); !ok || d.Href() != href {
			t.Errorf("%q: %q, %v; want %q", raw, d.Href(), ok, href)
		}
	}
	for _, raw := range []string{"https://bücher.example/", "https://0x7f.1/", "https://ex%41mple.com/", `https://hooks.example\x`, "https://a..example/", "https://u@hooks.example/", "https://hooks.example/a/../b", "https://hooks.example/a b", "https://01.2.3.4/", "https://example.123/", "https://xn--a.example/", "HTTPS://hooks.example/", "https://hooks.example:/"} {
		if d, ok := ParseDestination(raw); ok {
			t.Errorf("%q is inside the subset as %q; it must be refused", raw, d.Href())
		}
	}
}
