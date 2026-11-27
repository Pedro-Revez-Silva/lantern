package store

type Durability int32

const (
	Durable Durability = iota
	Ephemeral
)

const synchronousFull = 2

type WriteWatch func(class Durability, table string)

func (s *Store) WatchWrites(watch WriteWatch) func() {
	s.writes.Store(&watch)
	return func() { s.writes.Store(nil) }
}
