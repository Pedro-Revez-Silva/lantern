package main

import (
	"encoding/json"
	"os"
	"testing"
)

func TestOperatorEnvironmentMatchesNode24(t *testing.T) {
	data, err := os.ReadFile("testdata/operator-dotenv-node24.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct{ Name, Env, Database, Recordings string }
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	t.Chdir(t.TempDir())
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			if err := os.WriteFile(".env", []byte(tc.Env), 0o600); err != nil {
				t.Fatal(err)
			}
			got, err := operatorEnvironment(func(string) (string, bool) { return "", false })
			if want := (operatorEnv{tc.Database, tc.Recordings}); err != nil || got != want {
				t.Errorf("Go read %q, want %q from Node: %v", got, want, err)
			}
		})
	}
}
