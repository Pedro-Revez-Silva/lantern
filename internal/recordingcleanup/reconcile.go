package recordingcleanup

import (
	"errors"
	"os"
)

type PurgeFinding struct {
	PurgeItem
	Observed string
}

type ReturnFinding struct {
	ReturnItem
	Observed string
}

func (a *Archive) RecoverPurge(operation string) ([]PurgeFinding, error) {
	state, err := a.ReadJournal(operation, PurgeFormat)
	if err != nil {
		return nil, err
	}
	out := make([]PurgeFinding, 0, len(state.PurgeItems))
	for _, hash := range state.PurgeOrder {
		item := state.PurgeItems[hash]
		out = append(out, PurgeFinding{item, a.ObservePurge(item, state.Receipts[hash] == "removed")})
	}
	return out, nil
}

func (a *Archive) RecoverReturn(operation string) ([]ReturnFinding, error) {
	state, err := a.ReadJournal(operation, ReturnFormat)
	if err != nil {
		return nil, err
	}
	out := make([]ReturnFinding, 0, len(state.ReturnItems))
	for _, key := range state.ReturnOrder {
		item := state.ReturnItems[key]
		out = append(out, ReturnFinding{item, a.observeReturnOutcome(item.JournalItem)})
	}
	return out, nil
}

func (a *Archive) observeReturnOutcome(item JournalItem) string {
	switch observed := a.ObserveReturn(item); observed {
	case "occupied":
		published, err := a.InspectAsset(item.Hash, nil)
		if err != nil {
			return "unknown"
		}
		if published.State == "ok" {
			return "matching"
		}
		return "conflict"
	default:
		return observed
	}
}

func (a *Archive) RecoverOrphanPurge(operation string, known []JournalItem) ([]Observation, error) {
	state, err := a.ReadJournal(operation, OrphanPurgeFormat)
	if err != nil && len(known) == 0 {
		return nil, err
	}
	if len(known) == 0 {
		known = state.orphanItems()
	} else if err == nil && !sameJournalItems(known, state.orphanItems()) {
		return nil, errJournal
	}
	out := make([]Observation, 0, len(known))
	for _, item := range known {
		value := "unknown"
		switch {
		case errors.Is(err, os.ErrNotExist):
			value = a.ObserveOrphanPurge(item, false)
		case err != nil:
		case state.Receipts[item.Hash] == "removed":
			value = a.ObserveOrphanPurge(item, true)
		case !state.Intents[item.Hash]:
			value = "retained"
		default:
			value = a.ObserveOrphanPurge(item, false)
		}
		out = append(out, Observation{item.Hash, value})
	}
	return out, nil
}

func sameJournalItems(a, b []JournalItem) bool {
	if len(a) != len(b) {
		return false
	}
	for i, item := range a {
		if b[i] != item {
			return false
		}
	}
	return true
}
