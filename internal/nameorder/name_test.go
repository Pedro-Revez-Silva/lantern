package nameorder

import "testing"

func TestTheLatinShortcutMatchesFullDecomposition(t *testing.T) {
	var runes []rune
	for r := range latinBases {
		runes = append(runes, r)
	}
	runes = append(runes, 'a', ' ', 'Z')
	for _, a := range runes {
		for _, b := range runes {
			name := string([]rune{a, b})
			fast, ok := latinKey(name)
			if !ok {
				t.Fatalf("%q has no shortcut", name)
			}
			if slow := withoutMarks(decompose(name)); fast != slow {
				t.Fatalf("%q: shortcut %q, full decomposition %q", name, fast, slow)
			}
		}
	}
}
