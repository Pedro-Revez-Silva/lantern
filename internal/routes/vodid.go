package routes

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
)

const vodSessionDomain = "lanternd playback session v1"

func vodSessionCheck(random []byte) [sha256.Size]byte {
	return sha256.Sum256(append([]byte(vodSessionDomain), random...))
}

func newSessionID() string {
	var encoded [16]byte
	random := encoded[:12]
	_, _ = rand.Read(random)
	check := vodSessionCheck(random)
	copy(encoded[12:], check[:4])
	return hex.EncodeToString(encoded[:])
}

func nativeVODSessionID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for i := range len(id) {
		c := id[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	var encoded [16]byte
	_, _ = hex.Decode(encoded[:], []byte(id))
	check := vodSessionCheck(encoded[:12])
	return subtle.ConstantTimeCompare(encoded[12:], check[:4]) == 1
}
