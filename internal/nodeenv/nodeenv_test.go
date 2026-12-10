package nodeenv

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
)

type nodeCase struct {
	Env          map[string]string `json:"env"`
	QuickConnect *bool             `json:"quickConnect"`
	Acquisition  *bool             `json:"acquisition"`
}

func TestStandaloneSuppliesEveryProcessOwner(t *testing.T) {
	lookup, err := StandaloneLookup(func(name string) (string, bool) {
		if name == "LANTERN_ALLOW_SIGNUP" {
			return "true", true
		}
		return "", false
	})
	if err != nil {
		t.Fatal(err)
	}
	env := Load(lookup)
	if !env.LanterndOwnsFileRecords() || !env.Notification.LanterndOwns() ||
		env.BackgroundWorkOwner != "lanternd" || env.SubtitleOwner.Owner != "lanternd" ||
		env.TV.TunerOwner != "lanternd" || env.Demo || !env.AllowSignup {
		t.Fatal("standalone ownership or signup settings were not loaded")
	}
}

func TestOptionsMatchNode(t *testing.T) {
	raw, err := os.ReadFile("testdata/node-env.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []nodeCase
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("%d cases, %v", len(cases), err)
	}
	for i, c := range cases {
		options := Load(func(name string) (string, bool) {
			value, ok := c.Env[name]
			return value, ok
		})
		if c.QuickConnect != nil && options.Compat.QuickConnectAvailable() != *c.QuickConnect {
			t.Errorf("case %d %q: quick connect %v, Node said %v", i, c.Env, options.Compat.QuickConnectAvailable(), *c.QuickConnect)
		}
		if c.Acquisition != nil && options.AcquisitionReady != *c.Acquisition {
			t.Errorf("case %d %q: acquisition %v, Node said %v", i, c.Env, options.AcquisitionReady, *c.Acquisition)
		}
	}
}

func TestDemoAndSignUpFollowNodeRules(t *testing.T) {
	for _, c := range []struct {
		env               map[string]string
		demo, allowSignup bool
	}{
		{map[string]string{}, false, false},
		{map[string]string{"LANTERN_DEMO": ""}, false, false},
		{map[string]string{"LANTERN_DEMO": "true"}, true, true},
		{map[string]string{"LANTERN_DEMO": "false"}, false, false},
		{map[string]string{"LANTERN_DEMO": "False"}, false, false},
		{map[string]string{"LANTERN_DEMO": "0"}, false, false},
		{map[string]string{"LANTERN_DEMO": "no"}, false, false},
		{map[string]string{"LANTERN_DEMO": "TRUE"}, false, false},
		{map[string]string{"LANTERN_DEMO": "1", "LANTERN_ALLOW_SIGNUP": ""}, false, false},
		{map[string]string{"LANTERN_DEMO": "false", "LANTERN_ALLOW_SIGNUP": "true"}, false, true},
		{map[string]string{"LANTERN_DEMO": "true", "LANTERN_ALLOW_SIGNUP": "false"}, true, false},
		{map[string]string{"LANTERN_DEMO": "false", "LANTERN_ALLOW_SIGNUP": "TRUE"}, false, false},
	} {
		options := Load(func(name string) (string, bool) {
			value, ok := c.env[name]
			return value, ok
		})
		if options.Media.Demo != c.demo {
			t.Errorf("%q: media demo %v, want %v", c.env, options.Media.Demo, c.demo)
		}
		if options.Demo != c.demo || options.AllowSignup != c.allowSignup {
			t.Errorf("%q: demo %v sign-up %v, want %v %v", c.env, options.Demo, options.AllowSignup, c.demo, c.allowSignup)
		}
	}
}

func TestPTPTSettings(t *testing.T) {
	values := map[string]string{
		"LANTERN_PT_PT_INDEXER_ID":       "7",
		"LANTERN_PT_PT_INDEXER_NAME":     "RegionalDub",
		"LANTERN_PT_PT_TITLE_EXCEPTIONS": "Harbour Lights,Moon Café",
	}
	options := Load(func(name string) (string, bool) {
		value, ok := values[name]
		return value, ok
	})
	if options.PTPTIndexerID != "7" || options.PTPTIndexerName != "RegionalDub" {
		t.Fatalf("indexer %q named %q", options.PTPTIndexerID, options.PTPTIndexerName)
	}
	if !slices.Equal(options.PTPTTitleExceptions, []string{"Harbour Lights", "Moon Café"}) {
		t.Fatalf("title exceptions %q", options.PTPTTitleExceptions)
	}
}
