package main

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/nodeenv"
)

func TestLanterndSaysWhichSideOwnsNotificationDelivery(t *testing.T) {
	for _, c := range []struct {
		name    string
		owner   string
		chosen  api.Selection
		runs    bool
		log     string
		refused bool
	}{
		{"lanternd owns and serves the group", delivery.OwnerLanternd, api.Selection{All: true}, true, "lanternd owns notification delivery", false},
		{"lanternd owns but the group is not selected", delivery.OwnerLanternd, api.Selection{Groups: []string{"catalogue"}}, false, "", true},
		{"Node owns", "", api.Selection{All: true}, false, "Node owns notification delivery", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			var out bytes.Buffer
			runs, err := deliverySelection(slog.New(slog.NewTextHandler(&out, nil)), nodeenv.Options{Notification: delivery.Env{Owner: c.owner}}, c.chosen)
			if runs != c.runs || (err != nil) != c.refused || !strings.Contains(out.String(), c.log) {
				t.Fatalf("runs %v, error %v, logged %q", runs, err, out.String())
			}
		})
	}
}
