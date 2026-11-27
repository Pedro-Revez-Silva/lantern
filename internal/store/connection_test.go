package store

import (
	"context"
	"testing"
)

func TestDiscardedConnectionsLeaveTheStore(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	for range 8 {
		conn, err := s.write.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		s.discard(conn)
	}
	if err := s.Write(ctx, func(*Tx) error { return nil }); err != nil {
		t.Fatal(err)
	}
	count := 0
	s.connections.Range(func(_, _ any) bool {
		count++
		return true
	})
	if count != 2 {
		t.Fatalf("store retains %d connections with one reader and one writer open", count)
	}
}
