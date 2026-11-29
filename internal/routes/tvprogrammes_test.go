package routes

import (
	"encoding/base64"
	"testing"

	"lantern/internal/jsjson"
)

func TestTVProgrammeCursorUsesTheNodeJSONShape(t *testing.T) {
	input := `{"v":1,"s":"2026-11-29T18:00:00.000Z","n":7,"c":"tv-0123456789abcdef01234567","p":"tv-0123456789abcdef01234567-0123456789abcdef0123456789abcdef","u":1796572800000,"b":"0123456789abcdef0123456789abcdef"}`
	encoded := base64.RawURLEncoding.EncodeToString([]byte(input))
	cursor, ok := readTVProgrammeCursor(encoded)
	if !ok {
		t.Fatal("programme cursor did not decode")
	}
	roundTrip, err := jsjson.Marshal(cursor)
	if err != nil || string(roundTrip) != input {
		t.Fatalf("round trip = %s, %v", roundTrip, err)
	}
	if _, ok := readTVProgrammeCursor(encoded + "="); ok {
		t.Fatal("padded cursor was admitted")
	}
}
