package store

import (
	"context"
	"testing"

	"lantern/internal/jsstring"
)

func TestLoneSurrogatesAreBoundAsNodeBindsThem(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	high := jsstring.FromUnits([]uint16{'a', 0xD800, 'b'})
	low := jsstring.FromUnits([]uint16{'a', 0xDC00, 'b'})
	err := s.Write(ctx, func(tx *Tx) error {
		_, err := tx.Exec(ctx, "INSERT INTO settings (key,value) VALUES (?,?)", "surrogate", high)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	var stored string
	if err := raw.QueryRow("SELECT hex(value) FROM settings WHERE key='surrogate'").Scan(&stored); err != nil || stored != "61EFBFBD62" {
		t.Fatalf("stored %s, %v; Node stores 61EFBFBD62", stored, err)
	}
	for _, q := range []Querier{s} {
		var found int
		if err := q.QueryRow(ctx, "SELECT count(*) FROM settings WHERE value=?", low).Scan(&found); err != nil || found != 1 {
			t.Fatalf("a different lone surrogate found %d rows, %v; Node finds 1", found, err)
		}
	}
	err = s.Read(ctx, func(tx *ReadTx) error {
		var found int
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM settings WHERE value=? AND key=?", high, "surrogate").Scan(&found); err != nil || found != 1 {
			t.Fatalf("read transaction found %d rows, %v", found, err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
