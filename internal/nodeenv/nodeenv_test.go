package nodeenv

import (
	"encoding/json"
	"os"
	"testing"
)

type nodeCase struct {
	Env          map[string]string `json:"env"`
	QuickConnect *bool             `json:"quickConnect"`
	Acquisition  *bool             `json:"acquisition"`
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
		{map[string]string{}, true, true},
		{map[string]string{"LANTERN_DEMO": "false"}, false, false},
		{map[string]string{"LANTERN_DEMO": "FALSE"}, true, true},
		{map[string]string{"LANTERN_DEMO": "false", "LANTERN_ALLOW_SIGNUP": "true"}, false, true},
		{map[string]string{"LANTERN_DEMO": "true", "LANTERN_ALLOW_SIGNUP": "false"}, true, false},
		{map[string]string{"LANTERN_DEMO": "false", "LANTERN_ALLOW_SIGNUP": "TRUE"}, false, false},
	} {
		options := Load(func(name string) (string, bool) {
			value, ok := c.env[name]
			return value, ok
		})
		if options.Demo != c.demo || options.AllowSignup != c.allowSignup {
			t.Errorf("%q: demo %v sign-up %v, want %v %v", c.env, options.Demo, options.AllowSignup, c.demo, c.allowSignup)
		}
	}
}
