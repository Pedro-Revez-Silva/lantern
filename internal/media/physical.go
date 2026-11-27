package media

import (
	"math/big"
	"regexp"
)

var (
	physicalText = regexp.MustCompile(`^-?\d{1,20}$`)
	twoTo64      = new(big.Int).Lsh(big.NewInt(1), 64)
)

func CanonicalPhysical(text string) string {
	if !physicalText.MatchString(text) {
		return text
	}
	n, ok := new(big.Int).SetString(text, 10)
	if !ok {
		return text
	}
	if n.Sign() < 0 {
		if n.CmpAbs(new(big.Int).Rsh(twoTo64, 1)) > 0 {
			return text
		}
		n.Add(n, twoTo64)
	}
	if n.Cmp(twoTo64) >= 0 {
		return text
	}
	return n.String()
}

func samePhysical(a, b string) bool {
	return CanonicalPhysical(a) == CanonicalPhysical(b)
}
