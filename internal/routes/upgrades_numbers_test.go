package routes

import (
	"lantern/internal/jsjson"
	"math"
	"testing"
)

func TestStoredUpgradeNumbersControlPromotionAtFullPrecision(t *testing.T) {
	tests := []struct {
		value   any
		refuses bool
	}{
		{0.0, false},
		{-1.0, false},
		{720.5, true},
		{float64(1<<53 - 1), true},
		{float64(1 << 53), true},
		{1e308, true},
		{math.Inf(1), true},
		{math.Inf(-1), false},
		{math.NaN(), false},
		{"0x2d1", true},
		{"", false},
		{nil, false},
	}
	raw, err := jsjson.Parse(`{"goal":"quality","dynamicRange":"either","sources":[],"targetEdition":null,"acceptProviderEdition":false}`)
	if err != nil {
		t.Fatal(err)
	}
	obj := raw.(*jsjson.Object)
	facts := upgradeFacts{NominalHeight: 720, AudioChannels: 2}
	for _, tt := range tests {
		obj.Set("minHeight", tt.value)
		intent, err := storedUpgradeIntent(obj)
		if err != nil {
			t.Fatal(err)
		}
		c := upgradeContext{intent: intent, facts: upgradeFacts{NominalHeight: 480}}
		if got := c.verifyIncoming(facts, nil) != nil; got != tt.refuses {
			t.Errorf("minimum %v: refusal %t, want %t", tt.value, got, tt.refuses)
		}
		c.intent.MinHeight = 480
		if got := c.verifyIncoming(facts, tt.value) != nil; got != tt.refuses {
			t.Errorf("advertised %v: refusal %t, want %t", tt.value, got, tt.refuses)
		}
	}
}
