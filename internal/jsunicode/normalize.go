package jsunicode

import (
	"slices"
	"strings"
	"sync"

	"golang.org/x/text/unicode/norm"

	"lantern/internal/jsstring"
)

type normalUnit struct {
	r   rune
	ccc uint8
	raw string
}

type composedPair struct {
	starter, next rune
}

var (
	decompositions sync.Map
	compositions   sync.Map
)

func combiningClass(r rune) uint8 {
	if r >= 0xD800 && r <= 0xDFFF {
		return 0
	}
	return norm.NFD.PropertiesString(string(r)).CCC()
}

func decomposition(r rune, compatibility bool) []rune {
	key := r
	if compatibility {
		key = -1 - r
	}
	if known, ok := decompositions.Load(key); ok {
		return known.([]rune)
	}
	form := norm.NFD
	if compatibility {
		form = norm.NFKD
	}
	runes := []rune(form.String(string(r)))
	decompositions.Store(key, runes)
	return runes
}

func primaryComposite(starter, next rune) (rune, bool) {
	pair := composedPair{starter, next}
	if known, ok := compositions.Load(pair); ok {
		composite := known.(rune)
		return composite, composite >= 0
	}
	composed := []rune(norm.NFC.String(string([]rune{starter, next})))
	composite := rune(-1)
	if len(composed) == 1 {
		composite = composed[0]
	}
	compositions.Store(pair, composite)
	return composite, composite >= 0
}

func decomposed(s string, compatibility bool) []normalUnit {
	units := make([]normalUnit, 0, len(s))
	for i := 0; i < len(s); {
		r, size := jsstring.DecodeRune(s[i:])
		if r >= 0xD800 && r <= 0xDFFF {
			units = append(units, normalUnit{r: r, raw: s[i : i+size]})
		} else {
			for _, d := range decomposition(r, compatibility) {
				units = append(units, normalUnit{r: d, ccc: combiningClass(d)})
			}
		}
		i += size
	}
	for start := 0; start < len(units); {
		if units[start].ccc == 0 {
			start++
			continue
		}
		end := start
		for end < len(units) && units[end].ccc != 0 {
			end++
		}
		slices.SortStableFunc(units[start:end], func(a, b normalUnit) int { return int(a.ccc) - int(b.ccc) })
		start = end
	}
	return units
}

func composed(units []normalUnit) []normalUnit {
	out := make([]normalUnit, 0, len(units))
	starter := -1
	for _, u := range units {
		if starter >= 0 && u.raw == "" {
			last := out[len(out)-1]
			blocked := len(out)-1 > starter && (last.ccc == 0 || last.ccc >= u.ccc)
			if !blocked {
				if composite, ok := primaryComposite(out[starter].r, u.r); ok {
					out[starter] = normalUnit{r: composite, ccc: combiningClass(composite)}
					continue
				}
			}
		}
		if u.ccc == 0 {
			starter = -1
			if u.raw == "" {
				starter = len(out)
			}
		}
		out = append(out, u)
	}
	return out
}

func encode(units []normalUnit, capacity int) string {
	var out strings.Builder
	out.Grow(capacity)
	for _, u := range units {
		if u.raw != "" {
			out.WriteString(u.raw)
		} else {
			out.WriteRune(u.r)
		}
	}
	return out.String()
}

func NFD(s string) string { return encode(decomposed(s, false), len(s)) }

func NFKD(s string) string { return encode(decomposed(s, true), len(s)) }

func NFC(s string) string { return encode(composed(decomposed(s, false)), len(s)) }

func normalizedNFKC(s string) string { return encode(composed(decomposed(s, true)), len(s)) }
