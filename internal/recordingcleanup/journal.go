package recordingcleanup

import (
	"encoding/json"
	"errors"
	"os"
	"regexp"
	"slices"
	"sync"

	"lantern/internal/fileeffects"
)

type JournalFormat string

const (
	PurgeFormat          JournalFormat = "lantern-recording-purge-journal-v1"
	ReturnFormat         JournalFormat = "lantern-recording-purge-return-journal-v1"
	MultipleReturnFormat JournalFormat = "lantern-recording-purge-return-journal-v2"
	OrphanFormat         JournalFormat = "lantern-recording-orphan-journal-v1"
	OrphanPurgeFormat    JournalFormat = "lantern-recording-orphan-purge-journal-v1"
)

var (
	errJournal       = fileeffects.ErrJournal
	batchedJournal   = fileeffects.Limits{Bytes: 64 * 1048576, Line: 65536, Records: 200000}
	orphanJournal    = fileeffects.Limits{Bytes: 1048576, Line: 65536, Records: 64}
	decimalPattern   = regexp.MustCompile(`^[0-9]{1,20}$`)
	timestampPattern = regexp.MustCompile(`^-?[0-9]{1,24}$`)
)

func (f JournalFormat) bounds() (fileeffects.Limits, bool) {
	switch f {
	case PurgeFormat, ReturnFormat, MultipleReturnFormat:
		return batchedJournal, true
	case OrphanFormat, OrphanPurgeFormat:
		return orphanJournal, true
	default:
		return fileeffects.Limits{}, false
	}
}

type PurgeBegin struct {
	Kind       string   `json:"kind"`
	Action     string   `json:"action"`
	From       *string  `json:"from"`
	Recordings []string `json:"recordings"`
}

type ReturnBegin struct {
	Kind       string   `json:"kind"`
	Root       string   `json:"root"`
	Chain      []string `json:"chain"`
	Recordings []string `json:"recordings"`
}

type JournalItem struct {
	Hash     string               `json:"hash"`
	Owner    string               `json:"owner"`
	Item     string               `json:"item"`
	Identity fileeffects.Identity `json:"identity"`
}

type PurgeItem struct {
	JournalItem
	Stage string `json:"stage"`
}

type ReturnItem struct {
	JournalItem
	Action string `json:"action"`
}

type PurgeIntent struct {
	Kind  string      `json:"kind"`
	Batch int64       `json:"batch"`
	Items []PurgeItem `json:"items"`
}

type ReturnIntent struct {
	Kind  string       `json:"kind"`
	Batch int64        `json:"batch"`
	Items []ReturnItem `json:"items"`
}

type BatchReceipt struct {
	Kind   string `json:"kind"`
	Hash   string `json:"hash"`
	Item   string `json:"item"`
	Result string `json:"result"`
}

type ClaimIdentity struct {
	ID    string `json:"id"`
	Owner string `json:"owner"`
}

type OrphanBegin struct {
	Kind   string        `json:"kind"`
	Action string        `json:"action"`
	From   *string       `json:"from"`
	Claim  ClaimIdentity `json:"claim"`
	Items  []JournalItem `json:"items"`
}

type OrphanPurgeBegin struct {
	Kind   string        `json:"kind"`
	Action string        `json:"action"`
	From   string        `json:"from"`
	Claim  ClaimIdentity `json:"claim"`
	Items  []JournalItem `json:"items"`
}

type OrphanIntent struct {
	Kind string `json:"kind"`
	Hash string `json:"hash"`
}

type OrphanReceipt struct {
	Kind   string `json:"kind"`
	Hash   string `json:"hash"`
	Result string `json:"result"`
}

type Observation struct {
	Hash  string `json:"hash"`
	State string `json:"state"`
}

type OrphanOutcome struct {
	Kind  string        `json:"kind"`
	Items []Observation `json:"items"`
}

type JournalState struct {
	Operation       string
	Format          JournalFormat
	FirstAt         int64
	Records         int
	Begin           any
	PurgeItems      map[string]PurgeItem
	ReturnItems     map[string]ReturnItem
	PurgeOrder      []string
	ReturnOrder     []string
	Intents         map[string]bool
	Receipts        map[string]string
	Outcome         []Observation
	returnByReceipt map[string]ReturnItem
	returnHashes    map[string]bool
}

func parsePayload(format JournalFormat, raw json.RawMessage) (any, error) {
	var header struct {
		Kind string `json:"kind"`
	}
	if json.Unmarshal(raw, &header) != nil {
		return nil, errJournal
	}
	var payload any
	switch format {
	case PurgeFormat:
		switch header.Kind {
		case "begin":
			payload = new(PurgeBegin)
		case "intent":
			payload = new(PurgeIntent)
		case "receipt":
			payload = new(BatchReceipt)
		}
	case ReturnFormat, MultipleReturnFormat:
		switch header.Kind {
		case "begin":
			payload = new(ReturnBegin)
		case "intent":
			payload = new(ReturnIntent)
		case "receipt":
			payload = new(BatchReceipt)
		}
	case OrphanFormat, OrphanPurgeFormat:
		switch header.Kind {
		case "begin":
			if format == OrphanFormat {
				payload = new(OrphanBegin)
			} else {
				payload = new(OrphanPurgeBegin)
			}
		case "intent":
			payload = new(OrphanIntent)
		case "receipt":
			payload = new(OrphanReceipt)
		case "outcome":
			payload = new(OrphanOutcome)
		}
	}
	if payload == nil || json.Unmarshal(raw, payload) != nil {
		return nil, errJournal
	}
	return payload, nil
}

func validIDs(ids []string, max int) bool {
	if len(ids) == 0 || len(ids) > max {
		return false
	}
	for _, id := range ids {
		if !fileeffects.ValidID(id) {
			return false
		}
	}
	return true
}

func (item JournalItem) valid() bool {
	id := item.Identity
	return fileeffects.ValidHash(item.Hash) && fileeffects.ValidID(item.Owner) && fileeffects.ValidID(item.Item) &&
		decimalPattern.MatchString(id.Device) && decimalPattern.MatchString(id.Inode) &&
		decimalPattern.MatchString(id.Size) && timestampPattern.MatchString(id.Mtime) && id.Links == 1
}

func (item JournalItem) Valid() bool {
	return item.valid()
}

func validOrphanItems(items []JournalItem, claim ClaimIdentity, owner string) bool {
	if len(items) == 0 || len(items) > 8 || !validIDs([]string{claim.ID, claim.Owner}, 2) {
		return false
	}
	hashes, slots := map[string]bool{}, map[string]bool{}
	for _, item := range items {
		if !item.valid() || item.Owner != owner || hashes[item.Hash] || slots[item.Item] {
			return false
		}
		hashes[item.Hash], slots[item.Item] = true, true
	}
	return true
}

func (s *JournalState) begin(payload any) bool {
	switch value := payload.(type) {
	case *PurgeBegin:
		return (value.Action == "purge" || value.Action == "continue") &&
			(value.From == nil || fileeffects.ValidID(*value.From)) && validIDs(value.Recordings, 8)
	case *ReturnBegin:
		return fileeffects.ValidID(value.Root) && validIDs(value.Chain, 65) && validIDs(value.Recordings, 8)
	case *OrphanBegin:
		if value.Action == "stage" {
			return value.From == nil && validOrphanItems(value.Items, value.Claim, s.Operation)
		}
		return value.Action == "recover" && value.From != nil && fileeffects.ValidID(*value.From) &&
			*value.From != s.Operation && validOrphanItems(value.Items, value.Claim, *value.From)
	case *OrphanPurgeBegin:
		return value.Action == "purge" && fileeffects.ValidID(value.From) && value.From != s.Operation &&
			validOrphanItems(value.Items, value.Claim, value.From)
	default:
		return false
	}
}

func (s *JournalState) advance(payload any, at int64) (func(), error) {
	if s.Records == 0 {
		if !s.begin(payload) {
			return nil, errJournal
		}
		return func() {
			s.Begin, s.FirstAt = payload, at
			s.Records++
		}, nil
	}
	if s.Outcome != nil {
		return nil, errJournal
	}
	var apply func()
	switch value := payload.(type) {
	case *PurgeIntent:
		apply = s.purgeIntent(value)
	case *ReturnIntent:
		apply = s.returnIntent(value)
	case *BatchReceipt:
		apply = s.batchReceipt(value)
	case *OrphanIntent:
		apply = s.orphanIntent(value)
	case *OrphanReceipt:
		apply = s.orphanReceipt(value)
	case *OrphanOutcome:
		apply = s.orphanOutcome(value)
	}
	if apply == nil {
		return nil, errJournal
	}
	return func() { apply(); s.Records++ }, nil
}

func (s *JournalState) purgeIntent(value *PurgeIntent) func() {
	if value.Batch < 0 || value.Batch > 9007199254740991 || len(value.Items) == 0 || len(value.Items) > 64 {
		return nil
	}
	seen := map[string]bool{}
	for _, item := range value.Items {
		if !item.valid() || (item.Stage != "asset" && item.Stage != "staged") || s.PurgeItems[item.Hash].Hash != "" || seen[item.Hash] {
			return nil
		}
		seen[item.Hash] = true
	}
	return func() {
		for _, item := range value.Items {
			s.PurgeItems[item.Hash] = item
			s.PurgeOrder = append(s.PurgeOrder, item.Hash)
		}
	}
}

func (s *JournalState) returnIntent(value *ReturnIntent) func() {
	if value.Batch < 0 || value.Batch > 9007199254740991 || len(value.Items) == 0 || len(value.Items) > 64 {
		return nil
	}
	seenSlots, seenReceipts, seenHashes := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, item := range value.Items {
		slot, receipt := item.Owner+"/"+item.Item, item.Hash+"/"+item.Item
		if !item.valid() || (item.Action != "move" && item.Action != "matching") ||
			s.ReturnItems[slot].Hash != "" || s.returnByReceipt[receipt].Hash != "" ||
			seenSlots[slot] || seenReceipts[receipt] ||
			(s.Format == ReturnFormat && (s.returnHashes[item.Hash] || seenHashes[item.Hash])) {
			return nil
		}
		seenSlots[slot], seenReceipts[receipt], seenHashes[item.Hash] = true, true, true
	}
	return func() {
		for _, item := range value.Items {
			key := item.Owner + "/" + item.Item
			s.ReturnItems[key] = item
			s.ReturnOrder = append(s.ReturnOrder, key)
			s.returnByReceipt[item.Hash+"/"+item.Item] = item
			s.returnHashes[item.Hash] = true
		}
	}
}

func (s *JournalState) batchReceipt(value *BatchReceipt) func() {
	key := value.Hash
	if s.Format == PurgeFormat {
		item := s.PurgeItems[key]
		if item.Hash == "" || item.Item != value.Item || value.Result != "removed" {
			return nil
		}
	} else {
		key += "/" + value.Item
		if s.returnByReceipt[key].Action != "move" || value.Result != "returned" {
			return nil
		}
	}
	return s.receipt(key, value.Result)
}

func (s *JournalState) receipt(key, result string) func() {
	if s.Receipts[key] != "" {
		return nil
	}
	return func() { s.Receipts[key] = result }
}

func (s *JournalState) orphanItems() []JournalItem {
	switch begin := s.Begin.(type) {
	case *OrphanBegin:
		return begin.Items
	case *OrphanPurgeBegin:
		return begin.Items
	default:
		return nil
	}
}

func (s *JournalState) orphanIntent(value *OrphanIntent) func() {
	items := s.orphanItems()
	index := slices.IndexFunc(items, func(item JournalItem) bool { return item.Hash == value.Hash })
	if index < 0 || s.Intents[value.Hash] {
		return nil
	}
	if s.Format == OrphanPurgeFormat {
		for _, item := range items[:index] {
			if !s.Intents[item.Hash] {
				return nil
			}
		}
	}
	return func() { s.Intents[value.Hash] = true }
}

func (s *JournalState) orphanReceipt(value *OrphanReceipt) func() {
	if !s.Intents[value.Hash] {
		return nil
	}
	switch begin := s.Begin.(type) {
	case *OrphanBegin:
		if begin.Action == "stage" && value.Result != "staged" ||
			begin.Action == "recover" && value.Result != "returned" && value.Result != "matching" {
			return nil
		}
	case *OrphanPurgeBegin:
		if value.Result != "removed" {
			return nil
		}
	}
	return s.receipt(value.Hash, value.Result)
}

func (s *JournalState) orphanOutcome(value *OrphanOutcome) func() {
	items := s.orphanItems()
	if len(value.Items) != len(items) {
		return nil
	}
	states := []string{"published", "staged", "matching", "conflict", "missing", "unknown"}
	if s.Format == OrphanPurgeFormat {
		states = []string{"removed", "retained", "unknown"}
	}
	seen := map[string]bool{}
	for _, observation := range value.Items {
		hash := observation.Hash
		if seen[hash] || !slices.Contains(states, observation.State) ||
			!slices.ContainsFunc(items, func(item JournalItem) bool { return item.Hash == hash }) ||
			(s.Format == OrphanPurgeFormat && ((s.Receipts[hash] == "removed") != (observation.State == "removed"))) {
			return nil
		}
		seen[hash] = true
	}
	return func() { s.Outcome = value.Items }
}

func journalState(format JournalFormat, operation string) JournalState {
	return JournalState{
		Format: format, Operation: operation,
		PurgeItems: map[string]PurgeItem{}, ReturnItems: map[string]ReturnItem{},
		Intents: map[string]bool{}, Receipts: map[string]string{},
		returnByReceipt: map[string]ReturnItem{}, returnHashes: map[string]bool{},
	}
}

func ReadJournal(dir *os.File, archive, operation string, format JournalFormat) (*JournalState, error) {
	bounds, ok := format.bounds()
	if !ok || !fileeffects.ValidID(operation) {
		return nil, errJournal
	}
	data, err := fileeffects.ReadStable(dir, operation+".jsonl", bounds.Bytes, true)
	if err != nil {
		return nil, err
	}
	return parseJournal(data, archive, operation, format, bounds)
}

func parseJournal(data []byte, archive, operation string, format JournalFormat, bounds fileeffects.Limits) (*JournalState, error) {
	state := journalState(format, operation)
	var payload any
	err := fileeffects.ParseJournal(data, archive, operation, bounds,
		func(wire string, raw json.RawMessage) ([]byte, error) {
			if wire != string(format) && !(format == ReturnFormat && wire == string(MultipleReturnFormat)) {
				return nil, errJournal
			}
			state.Format = JournalFormat(wire)
			var err error
			payload, err = parsePayload(state.Format, raw)
			if err != nil {
				return nil, err
			}
			return fileeffects.EncodeJSON(payload)
		}, func(entry fileeffects.JournalEntry) error {
			advance, err := state.advance(payload, entry.At)
			if err != nil {
				return err
			}
			advance()
			return nil
		})
	if err != nil {
		return nil, err
	}
	return &state, nil
}

type Journal struct {
	mu     sync.Mutex
	state  JournalState
	writer *fileeffects.Journal
}

func CreateJournal(dir *os.File, archive, operation string, format JournalFormat, begin any, at int64) (*Journal, error) {
	bounds, ok := format.bounds()
	if !ok {
		return nil, errJournal
	}
	state := journalState(format, operation)
	payload, err := canonicalPayload(format, begin)
	if err != nil {
		return nil, err
	}
	advance, err := state.advance(payload, at)
	if err != nil {
		return nil, err
	}
	advance()
	writer, err := fileeffects.CreateJournal(dir, string(format), archive, operation, bounds, payload, at)
	if err != nil {
		return nil, err
	}
	return &Journal{state: state, writer: writer}, nil
}

func canonicalPayload(format JournalFormat, value any) (any, error) {
	data, err := fileeffects.EncodeJSON(value)
	if err != nil {
		return nil, err
	}
	payload, err := parsePayload(format, data)
	if err != nil {
		return nil, err
	}
	canonical, err := fileeffects.EncodeJSON(payload)
	if err != nil || string(canonical) != string(data) {
		return nil, errors.Join(errJournal, err)
	}
	return payload, nil
}

func (j *Journal) Append(value any, at int64) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	payload, err := canonicalPayload(j.state.Format, value)
	if err != nil {
		return err
	}
	advance, err := j.state.advance(payload, at)
	if err != nil {
		return err
	}
	if err := j.writer.Append(payload, at); err != nil {
		return err
	}
	advance()
	return nil
}

func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.writer.Close()
}
