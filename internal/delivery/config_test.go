package delivery

import (
	"bufio"
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"testing"
	"unicode"
)

type nodeConfigCase struct {
	Env         map[string]string `json:"env"`
	State       string            `json:"state"`
	Problem     *string           `json:"problem"`
	URL         *string           `json:"url"`
	Topic       *string           `json:"topic"`
	Link        *string           `json:"link"`
	Label       *string           `json:"label"`
	Fingerprint *string           `json:"fingerprint"`
}

func text(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func TestConfigurationResolvesAsNodeDoesOrIsRefusedAsOutsideTheSubset(t *testing.T) {
	raw, err := os.ReadFile("testdata/config-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []nodeConfigCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	outside := 0
	for _, c := range cases {
		env := LoadEnv(func(name string) (string, bool) { v, ok := c.Env[name]; return v, ok })
		got := Resolve(env.Options())
		if got.Outside {
			outside++
			continue
		}
		var link string
		if got.Link != nil {
			link = *got.Link
		}
		want := []string{c.State, text(c.Problem), text(c.URL), text(c.Topic), text(c.Link), text(c.Label), text(c.Fingerprint)}
		have := []string{got.State, got.Problem, got.URL, got.Topic, link, got.Label, got.Fingerprint}
		if strings.Join(want, "|") != strings.Join(have, "|") {
			t.Errorf("%v:\n Node %q\n Go   %q", c.Env, want, have)
		}
	}
	t.Logf("%d Node cases, %d held as outside the subset", len(cases), outside)
	if outside == 0 || outside > len(cases)/4 {
		t.Errorf("%d of %d cases fall outside the subset", outside, len(cases))
	}
}

func TestLabelLettersAreNodesLettersAndNumbers(t *testing.T) {
	file, err := os.Open("testdata/label-letters-node.txt")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	node := &unicode.RangeTable{}
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		lo, hi, _ := strings.Cut(scanner.Text(), "-")
		from, _ := strconv.ParseUint(lo, 16, 32)
		to, _ := strconv.ParseUint(hi, 16, 32)
		node.R32 = append(node.R32, unicode.Range32{Lo: uint32(from), Hi: uint32(to), Stride: 1})
	}
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if r >= 0xD800 && r <= 0xDFFF || strings.ContainsRune(" .,'()&_-", r) {
			continue
		}
		if labelCharacter(r) != unicode.Is(node, r) {
			t.Fatalf("U+%04X: Go says %v, Node's [\\p{L}\\p{N}] says %v", r, labelCharacter(r), unicode.Is(node, r))
		}
	}
}
