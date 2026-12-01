package librarycleanup

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const (
	FormatV1 = "lantern-quarantine-journal-v1"
	FormatV2 = "lantern-quarantine-journal-v2"
	maxSafe  = 1<<53 - 1
)

var (
	bounds      = fileeffects.Limits{Bytes: 16 * 1048576, Line: 65536, Records: 10000}
	libraryID   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)
	catalogueID = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,200}$`)
	slotID      = regexp.MustCompile(`^(main|(alias|side)-([0-9]|[12][0-9]|3[01]))$`)
	holdID      = regexp.MustCompile(`^\.hold-[a-f0-9]{32}-[a-z0-9-]{1,12}$`)
	digits      = regexp.MustCompile(`^[0-9]{1,20}$`)
	mtime       = regexp.MustCompile(`^-?[0-9]{1,24}$`)
)

var (
	ErrEvidence        = errors.New("Invalid lifecycle journal evidence.")
	errUnreadable      = errors.New("Quarantine journal is unreadable; it was preserved.")
	errIncomplete      = errors.New("Quarantine journal has an incomplete record; it was preserved.")
	errBounds          = errors.New("Quarantine journal exceeds its bounds.")
	errInvalidRecord   = errors.New("Quarantine journal is invalid; it was preserved.")
	errInvalidChain    = errors.New("Quarantine journal chain is invalid; it was preserved.")
	errInvalidHistory  = errors.New("Quarantine journal history is inconsistent; it was preserved.")
	ErrWitness         = errors.New("Quarantine journal disagrees with the saved database witness. Review recovery first.")
	ErrAhead           = errors.New("The journal is ahead of its database witness. Review recovery first.")
	ErrHeadChanged     = errors.New("The quarantine journal changed. Review its current state again.")
	ErrReconcileChange = errors.New("The journal changed during recovery review.")
)

type Head struct {
	Sequence int    `json:"sequence"`
	Hash     string `json:"hash"`
}

func EmptyHead() Head {
	return Head{Hash: fileeffects.EmptyHash()}
}

type ItemKey struct {
	OperationID string `json:"operationId"`
	ItemID      string `json:"itemId"`
}

type OperationItem struct {
	ItemKey
	Epoch int64 `json:"epoch"`
}

type Entry struct {
	Slot           string               `json:"slot"`
	FileID         string               `json:"fileId"`
	SourceRelative string               `json:"sourceRelative"`
	Identity       fileeffects.Identity `json:"identity"`
}

type PurgeEntry struct {
	Slot     string               `json:"slot"`
	Hold     string               `json:"hold"`
	Identity fileeffects.Identity `json:"identity"`
}

type Intent struct {
	OperationItem
	Action       string       `json:"action"`
	Entries      []Entry      `json:"-"`
	From         ItemKey      `json:"-"`
	PurgeEntries []PurgeEntry `json:"-"`
}

type Outcome struct {
	OperationItem
	State string `json:"state"`
}

type Receipt struct {
	OperationItem
	Slot   string `json:"slot"`
	Result string `json:"result"`
}

type baseIntent struct {
	OperationItem
	Action string `json:"action"`
}

type quarantineIntent struct {
	baseIntent
	Entries []Entry `json:"entries"`
}

type recoveryIntent struct {
	baseIntent
	FromOperationID string `json:"fromOperationId"`
	FromItemID      string `json:"fromItemId"`
}

type purgeIntent struct {
	recoveryIntent
	Entries []PurgeEntry `json:"entries"`
}

type journalPayload struct {
	Kind  string `json:"kind"`
	Value any    `json:"value"`
}

type journalBody struct {
	Format   string         `json:"format"`
	Sequence int            `json:"sequence"`
	Previous string         `json:"previous"`
	Instance string         `json:"instance"`
	Library  string         `json:"library"`
	At       int64          `json:"at"`
	Payload  journalPayload `json:"payload"`
}

type journalRecord struct {
	journalBody
	Hash string `json:"hash"`
}

type record struct {
	kind    string
	item    OperationItem
	intent  Intent
	outcome Outcome
	receipt Receipt
	payload journalPayload
	raw     []byte
	head    Head
	at      int64
}

func validKey(key ItemKey) bool {
	return fileeffects.ValidID(key.OperationID) && fileeffects.ValidID(key.ItemID)
}

func validItem(item OperationItem) bool {
	return validKey(item.ItemKey) && item.Epoch >= 0 && item.Epoch <= maxSafe
}

func validIdentity(v fileeffects.Identity) bool {
	return digits.MatchString(v.Device) && digits.MatchString(v.Inode) && digits.MatchString(v.Size) &&
		mtime.MatchString(v.Mtime) && v.Links >= 1 && v.Links <= 65535
}

func validRelative(path string) bool {
	if path == "" || jsstring.CodePoints(path) > 4096 || strings.ContainsAny(path, "\\\x00") {
		return false
	}
	for component := range strings.SplitSeq(path, "/") {
		if component == "" || component == "." || component == ".." {
			return false
		}
	}
	return true
}

func validStage(entries []Entry) bool {
	if len(entries) < 1 || len(entries) > 32 {
		return false
	}
	slots, paths := map[string]bool{}, map[string]bool{}
	for _, entry := range entries {
		if !slotID.MatchString(entry.Slot) || !catalogueID.MatchString(entry.FileID) ||
			!validRelative(entry.SourceRelative) || !validIdentity(entry.Identity) || slots[entry.Slot] || paths[entry.SourceRelative] {
			return false
		}
		slots[entry.Slot], paths[entry.SourceRelative] = true, true
	}
	return slots["main"]
}

func validPurge(entries []PurgeEntry) bool {
	if len(entries) < 1 || len(entries) > 32 {
		return false
	}
	slots, holds := map[string]bool{}, map[string]bool{}
	for _, entry := range entries {
		if !slotID.MatchString(entry.Slot) || !holdID.MatchString(entry.Hold) ||
			!validIdentity(entry.Identity) || slots[entry.Slot] || holds[entry.Hold] {
			return false
		}
		slots[entry.Slot], holds[entry.Hold] = true, true
	}
	return true
}

func makeIntent(intent Intent) (record, error) {
	if !validItem(intent.OperationItem) {
		return record{}, ErrEvidence
	}
	base := baseIntent{intent.OperationItem, intent.Action}
	from := recoveryIntent{base, intent.From.OperationID, intent.From.ItemID}
	var value any
	switch intent.Action {
	case "quarantine":
		if !validStage(intent.Entries) {
			return record{}, ErrEvidence
		}
		intent.Entries = slices.Clone(intent.Entries)
		value = quarantineIntent{base, intent.Entries}
	case "recover":
		if !validKey(intent.From) {
			return record{}, ErrEvidence
		}
		value = from
	case "purge":
		if !validKey(intent.From) || !validPurge(intent.PurgeEntries) {
			return record{}, ErrEvidence
		}
		intent.PurgeEntries = slices.Clone(intent.PurgeEntries)
		value = purgeIntent{from, intent.PurgeEntries}
	default:
		return record{}, ErrEvidence
	}
	return record{kind: "intent", item: intent.OperationItem, intent: intent, payload: journalPayload{"intent", value}}, nil
}

func makeOutcome(outcome Outcome) (record, error) {
	if !validItem(outcome.OperationItem) || !slices.Contains([]string{"not-moved", "staged", "restored", "purged", "partial", "conflict", "unknown"}, outcome.State) {
		return record{}, ErrEvidence
	}
	return record{kind: "outcome", item: outcome.OperationItem, outcome: outcome, payload: journalPayload{"outcome", outcome}}, nil
}

func makeReceipt(receipt Receipt) (record, error) {
	if !validItem(receipt.OperationItem) || !slotID.MatchString(receipt.Slot) || receipt.Result != "removed" {
		return record{}, ErrEvidence
	}
	return record{kind: "receipt", item: receipt.OperationItem, receipt: receipt, payload: journalPayload{"receipt", receipt}}, nil
}

func parseIntent(raw json.RawMessage) (record, error) {
	var wire struct {
		baseIntent
		FromOperationID string            `json:"fromOperationId"`
		FromItemID      string            `json:"fromItemId"`
		Entries         []json.RawMessage `json:"entries"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil || len(wire.Entries) > 32 {
		return record{}, ErrEvidence
	}
	intent := Intent{OperationItem: wire.OperationItem, Action: wire.Action, From: ItemKey{wire.FromOperationID, wire.FromItemID}}
	for _, raw := range wire.Entries {
		if intent.Action == "purge" {
			var entry PurgeEntry
			if err := json.Unmarshal(raw, &entry); err != nil {
				return record{}, ErrEvidence
			}
			intent.PurgeEntries = append(intent.PurgeEntries, entry)
			continue
		}
		var entry struct {
			Slot           string               `json:"slot"`
			FileID         string               `json:"fileId"`
			SourceRelative json.RawMessage      `json:"sourceRelative"`
			Identity       fileeffects.Identity `json:"identity"`
		}
		if err := json.Unmarshal(raw, &entry); err != nil {
			return record{}, ErrEvidence
		}
		value, err := jsjson.Parse(string(entry.SourceRelative))
		path, ok := value.(string)
		if err != nil || !ok {
			return record{}, ErrEvidence
		}
		intent.Entries = append(intent.Entries, Entry{entry.Slot, entry.FileID, path, entry.Identity})
	}
	return makeIntent(intent)
}

func parsePayload(kind string, value json.RawMessage) (record, error) {
	switch kind {
	case "intent":
		return parseIntent(value)
	case "outcome":
		var outcome Outcome
		if err := json.Unmarshal(value, &outcome); err == nil {
			return makeOutcome(outcome)
		}
	case "receipt":
		var receipt Receipt
		if err := json.Unmarshal(value, &receipt); err == nil {
			return makeReceipt(receipt)
		}
	}
	return record{}, ErrEvidence
}

type Item struct {
	Intent   Intent
	Outcome  *Outcome
	Removed  []string
	At       int64
	Sequence int
}

type journalItem struct {
	intent   record
	outcome  *record
	receipts map[string]record
}

type operation struct {
	action string
	epoch  int64
}

type history struct {
	hashes     []string
	items      map[ItemKey]*journalItem
	keys       []ItemKey
	operations map[string]operation
	epoch      int64
}

func emptyHistory() history {
	return history{hashes: []string{fileeffects.EmptyHash()}, items: map[ItemKey]*journalItem{}, operations: map[string]operation{}}
}

func (h *history) head() Head {
	return Head{len(h.hashes) - 1, h.hashes[len(h.hashes)-1]}
}

func (h *history) format(next record) string {
	switch next.kind {
	case "receipt":
		return FormatV2
	case "intent":
		if next.intent.Action == "purge" {
			return FormatV2
		}
	case "outcome":
		if prior := h.items[next.item.ItemKey]; prior != nil && prior.intent.intent.Action == "purge" {
			return FormatV2
		}
	}
	return FormatV1
}

func replayRecord(prior, next record, refusal string) (record, error) {
	if !bytes.Equal(prior.raw, next.raw) {
		return record{}, errors.New(refusal)
	}
	return prior, nil
}

func (h *history) validate(next record) (record, error) {
	prior := h.items[next.item.ItemKey]
	switch next.kind {
	case "intent":
		if prior != nil {
			return replayRecord(prior.intent, next, "This lifecycle operation already names different evidence.")
		}
		intent := next.intent
		known, exists := h.operations[intent.OperationID]
		if (exists && known != (operation{intent.Action, intent.Epoch})) || (!exists && intent.Epoch < h.epoch) {
			return record{}, errors.New("Lifecycle operation epochs or actions disagree.")
		}
		if intent.Action != "quarantine" {
			origin := h.items[intent.From]
			if origin == nil || origin.intent.intent.Action != "quarantine" {
				return record{}, errors.New("Recovery and purge must reference a known quarantine intent.")
			}
			for _, entry := range intent.PurgeEntries {
				if !slices.ContainsFunc(origin.intent.intent.Entries, func(candidate Entry) bool { return candidate.Slot == entry.Slot }) {
					return record{}, errors.New("A purge may name only slots of its quarantine intent.")
				}
			}
		}
	case "receipt":
		if prior == nil || prior.intent.intent.Action != "purge" || prior.intent.item.Epoch != next.item.Epoch ||
			!slices.ContainsFunc(prior.intent.intent.PurgeEntries, func(entry PurgeEntry) bool { return entry.Slot == next.receipt.Slot }) {
			return record{}, errors.New("This removal receipt has no matching purge intent.")
		}
		if earlier, exists := prior.receipts[next.receipt.Slot]; exists {
			return replayRecord(earlier, next, "This removal already has a different receipt.")
		}
		if prior.outcome != nil {
			return record{}, errors.New("This purge already has an outcome.")
		}
	case "outcome":
		if prior == nil || prior.intent.item.Epoch != next.item.Epoch {
			return record{}, errors.New("This lifecycle outcome has no matching intent.")
		}
		action, state := prior.intent.intent.Action, next.outcome.State
		if (state == "staged" && action != "quarantine") || (state == "restored" && action != "recover") || (state == "purged" && action != "purge") {
			return record{}, errors.New("This lifecycle outcome does not match its action.")
		}
		if prior.outcome != nil {
			return replayRecord(*prior.outcome, next, "This lifecycle operation already has a different outcome.")
		}
	}
	return record{}, nil
}

func (h *history) accept(next record) {
	key := next.item.ItemKey
	switch next.kind {
	case "intent":
		h.items[key] = &journalItem{intent: next, receipts: map[string]record{}}
		h.keys = append(h.keys, key)
		h.operations[key.OperationID] = operation{next.intent.Action, next.item.Epoch}
		h.epoch = max(h.epoch, next.item.Epoch)
	case "receipt":
		h.items[key].receipts[next.receipt.Slot] = next
	case "outcome":
		h.items[key].outcome = &next
	}
	h.hashes = append(h.hashes, next.head.Hash)
}

func (h *history) read(data []byte, instance, library string) error {
	err := fileeffects.WalkJournal(bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf}), bounds, func(sequence int, line []byte) error {
		var wire struct {
			Format   string `json:"format"`
			Sequence int    `json:"sequence"`
			Previous string `json:"previous"`
			Instance string `json:"instance"`
			Library  string `json:"library"`
			At       int64  `json:"at"`
			Payload  struct {
				Kind  string          `json:"kind"`
				Value json.RawMessage `json:"value"`
			} `json:"payload"`
			Hash string `json:"hash"`
		}
		if err := json.Unmarshal(line, &wire); err != nil || (wire.Format != FormatV1 && wire.Format != FormatV2) ||
			wire.Sequence < 1 || wire.At < 0 || wire.At > maxSafe || !fileeffects.ValidHash(wire.Hash) ||
			!fileeffects.ValidHash(wire.Previous) || !fileeffects.ValidID(wire.Instance) || !libraryID.MatchString(wire.Library) {
			return errInvalidRecord
		}
		next, err := parsePayload(wire.Payload.Kind, wire.Payload.Value)
		if err != nil {
			return errInvalidRecord
		}
		if wire.Instance != instance || wire.Library != library || wire.Sequence != sequence || wire.Previous != h.head().Hash || wire.Format != h.format(next) {
			return errInvalidChain
		}
		body := journalBody{wire.Format, sequence, wire.Previous, instance, library, wire.At, next.payload}
		encoded, err := jsjson.Marshal(body)
		if err != nil || fileeffects.Digest(encoded) != wire.Hash {
			return errInvalidChain
		}
		original, err := jsjson.Marshal(journalRecord{body, wire.Hash})
		if err != nil || !bytes.Equal(original, line) {
			return errInvalidChain
		}
		next.raw, err = jsjson.Marshal(next.payload)
		if err != nil {
			return errInvalidHistory
		}
		if replay, err := h.validate(next); err != nil || replay.kind != "" {
			return errInvalidHistory
		}
		next.head, next.at = Head{sequence, wire.Hash}, wire.At
		h.accept(next)
		return nil
	})
	switch err {
	case fileeffects.ErrJournalEncoding:
		return errUnreadable
	case fileeffects.ErrIncomplete:
		return errIncomplete
	case fileeffects.ErrJournalLimit:
		return errBounds
	default:
		return err
	}
}
