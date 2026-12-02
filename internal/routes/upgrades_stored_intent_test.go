package routes

import (
	"fmt"
	"strings"
	"testing"

	"lantern/internal/jsjson"
)

func TestStoredUpgradeIntentCoercesThresholdsDuringImport(t *testing.T) {
	for _, test := range []struct {
		name, numbers, want string
		height, audio       int
	}{
		{"below minimum", `"minHeight":720.5`, "outside the reviewed range", 720, 2},
		{"at minimum", `"minHeight":720`, "", 720, 2},
		{"above minimum", `"minHeight":719.5`, "", 720, 2},
		{"below maximum", `"maxHeight":720.5`, "", 720, 2},
		{"at maximum", `"maxHeight":720`, "", 720, 2},
		{"above maximum", `"maxHeight":719.5`, "outside the reviewed range", 720, 2},
		{"below audio minimum", `"minAudioChannels":2.5`, "review requires at least 2.5 channels", 720, 2},
		{"at audio minimum", `"minAudioChannels":2`, "", 720, 2},
		{"above audio minimum", `"minAudioChannels":1.5`, "", 720, 2},
		{"array minimum", `"minHeight":[1080]`, "outside the reviewed range", 720, 2},
		{"array maximum", `"maxHeight":[720]`, "outside the reviewed range", 1080, 2},
		{"array audio", `"minAudioChannels":[6]`, "review requires at least 5.1", 720, 2},
		{"nested array audio", `"minAudioChannels":[["2"]]`, "review requires at least 2 channels", 720, 1},
		{"text audio", `"minAudioChannels":"2"`, "review requires at least 2 channels", 720, 1},
		{"empty maximum", `"maxHeight":[]`, "outside the reviewed range", 720, 2},
		{"null maximum", `"maxHeight":null`, "", 720, 2},
		{"uncoercible array", `"minHeight":[6,0]`, "", 720, 2},
		{"plain object", `"minHeight":{}`, "", 720, 2},
		{"boolean audio", `"minAudioChannels":true`, "", 720, 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			raw, err := jsjson.Parse(fmt.Sprintf(`{"goal":"quality","dynamicRange":"either","sources":[],"targetEdition":null,"acceptProviderEdition":false,%s}`, test.numbers))
			if err != nil {
				t.Fatal(err)
			}
			intent, err := storedUpgradeIntent(raw)
			if err != nil {
				t.Fatal(err)
			}
			c := upgradeContext{intent: intent, facts: upgradeFacts{NominalHeight: 480}}
			refusal := c.verifyIncoming(upgradeFacts{NominalHeight: test.height, AudioChannels: test.audio}, nil)
			if test.want == "" {
				if refusal != nil {
					t.Fatalf("refused a control that Node accepts: %v", refusal)
				}
			} else if refusal == nil || !strings.Contains(refusal.Error(), test.want) {
				t.Fatalf("Go refusal %v, Node says %q", refusal, test.want)
			}
		})
	}
}

func TestStoredUpgradeIntentRejectsThresholdsThatThrowOnCoercion(t *testing.T) {
	for _, field := range []string{"minHeight", "maxHeight", "minAudioChannels"} {
		raw, err := jsjson.Parse(fmt.Sprintf(`{"goal":"quality","dynamicRange":"either","sources":[],"targetEdition":null,"acceptProviderEdition":false,%q:[{"toString":null}]}`, field))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := storedUpgradeIntent(raw); err == nil {
			t.Errorf("%s: accepted threshold that throws in Node", field)
		}
	}
}
