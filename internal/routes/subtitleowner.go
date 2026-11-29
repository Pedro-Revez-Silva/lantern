package routes

import (
	"context"
	"net/http"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
	"lantern/internal/nodepath"
	"lantern/internal/subtitleevidence"
)

const SubtitleOwnerGroup = "subtitle-owner"
const subtitleOwnerPath = "manage/subtitle-owner"
const subtitleOwnerUnknown = "Unknown subtitle owner endpoint."
const subtitleOwnerGone = "This subtitle request is not available."
const subtitleOwnerBadConfig = "The subtitle owner is not configured correctly."
const subtitleOwnerUnavailable = "The subtitle owner is not available with the supported request interface."
const subtitleOwnerPolicyStale = "Subtitle owner requests changed since this review. Review it again."
const subtitleOwnerShortCall = 30 * time.Second
const ownerMaxInteger = 1<<53 - 1

var subtitleOwnerKey = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,100}$`)
var subtitleOwnerRequestPath = regexp.MustCompile(`^manage/subtitle-owner/requests/([a-f0-9]{32})(?:/(confirm|cancel|reconcile))?$`)
var subtitleOwnerLanguage = regexp.MustCompile(`^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$`)
var subtitleOwnerCost = regexp.MustCompile(`^(0|[1-9][0-9]{0,12})$`)
var subtitleOwnerCode = regexp.MustCompile(`^[a-z0-9_]{1,64}$`)

var subtitleOwnerMethods = []string{"existing", "providers", "local_transcription", "paid_translation", "paid_transcription"}

type subtitleOwnerRoutes struct {
	env    nodeenv.SubtitleOwner
	media  media.Options
	mu     sync.Mutex
	permit sync.RWMutex
	runs   map[string]subtitleOwnerRun
	proc   *mediaproc.SubtitleOwnerProcess
	cache  subtitleCapabilitiesCache
}

type subtitleOwnerSetup struct {
	state    string
	mappings subtitleevidence.MappingSet
}

type subtitleOwnerRun struct {
	context context.Context
	cancel  context.CancelFunc
	binding subtitleOwnerBinding
}

func subtitleOwnerDefinitions(env nodeenv.Options) []api.Route {
	owner := &subtitleOwnerRoutes{env: env.SubtitleOwner, media: env.Media, runs: make(map[string]subtitleOwnerRun)}
	withheld := ""
	if env.SubtitleOwner.Owner != "lanternd" {
		withheld = "subtitle request ownership is at Node"
	}
	return []api.Route{
		{Group: SubtitleOwnerGroup, Method: "*", Path: subtitleOwnerPath, NotReady: "subtitle owner management awaits independent review",
			Withheld: withheld, StartupOnly: true, Start: owner.start, Tables: subtitleOwnerTables, Handle: owner.handle},
		{Group: SubtitleOwnerGroup, Method: "*", Path: subtitleOwnerPath + "/*", Handle: owner.handle},
	}
}

func (o *subtitleOwnerRoutes) start(kernel *api.Kernel) string {
	if jsstring.Trim(o.env.Command) != "" {
		process, err := mediaproc.NewSubtitleOwnerProcess(o.processOptions())
		if err == nil {
			o.proc = process
			kernel.OnClose(process.Close)
		}
	}
	return ""
}

func (o *subtitleOwnerRoutes) processOptions() mediaproc.SubtitleOwnerConfig {
	var names []string
	if raw := jsstring.Trim(o.env.Environment); raw != "" {
		for _, name := range strings.Split(raw, ",") {
			names = append(names, jsstring.Trim(name))
		}
	}
	return mediaproc.SubtitleOwnerConfig{Command: jsstring.Trim(o.env.Command), Config: jsstring.Trim(o.env.Config), Environment: names}
}

func (o *subtitleOwnerRoutes) setup() (subtitleOwnerSetup, string) {
	var setup subtitleOwnerSetup
	if jsstring.Trim(o.env.Command) == "" {
		return setup, "not_configured"
	}
	state := jsstring.Trim(o.env.State)
	if path, ok := subtitleevidence.CleanPath(state); !ok || path != state || state == "/" || !o.media.SeparateFromMedia(state) ||
		!mediaproc.ValidSubtitleOwnerConfig(o.processOptions()) {
		return setup, "configuration_invalid"
	}
	mappings, ok := subtitleevidence.ParseMappings(o.env.PathMap)
	if !ok {
		return setup, "configuration_invalid"
	}
	mappings, ok = mappings.Resolve()
	if !ok {
		return setup, "configuration_invalid"
	}
	return subtitleOwnerSetup{state, mappings}, ""
}

func subtitleOwnerAdmin(s *api.Scope) error {
	if s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, "Demo profiles cannot manage subtitle owner requests.")
	}
	_, err := s.RequireAdministrator()
	return err
}

func (o *subtitleOwnerRoutes) handle(r *api.Request) (api.Response, error) {
	bucket, limit := "write", 20
	if r.HTTP.Method == http.MethodGet {
		bucket, limit = "read", 120
	}
	if err := r.RateLimit("subtitle-owner:"+bucket+":"+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(subtitleOwnerAdmin); err != nil {
		return api.Response{}, err
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	if r.HTTP.Method == http.MethodGet {
		switch path {
		case subtitleOwnerPath + "/files":
			return o.choices(r)
		case subtitleOwnerPath + "/requests":
			return o.list(r)
		}
	}
	if r.SearchSize() != 0 {
		return api.Response{}, api.Fail(400, api.MessageInvalidFields)
	}
	one := subtitleOwnerRequestPath.FindStringSubmatch(path)
	if r.HTTP.Method == http.MethodGet {
		if path == subtitleOwnerPath {
			return o.status(r)
		}
		if one != nil && one[2] == "" {
			if err := expireSubtitleReviews(r); err != nil {
				return api.Response{}, err
			}
			return o.requestResponse(r, one[1], 200)
		}
	}
	if r.HTTP.Method == http.MethodPost {
		switch path {
		case subtitleOwnerPath + "/policy":
			return o.setPolicy(r)
		case subtitleOwnerPath + "/reviews":
			return o.review(r)
		}
		if one != nil {
			switch one[2] {
			case "confirm":
				return o.confirm(r, one[1])
			case "cancel":
				return o.cancel(r, one[1])
			case "reconcile":
				return o.reconcile(r, one[1])
			}
		}
	}
	return api.Response{}, api.Fail(404, subtitleOwnerUnknown)
}

func subtitleOwnerJSON(body any, status int) api.Response {
	result := api.JSON(body)
	result.Status = status
	result.CacheControl = "private, no-store"
	return result
}

func subtitleObject(value any) *jsjson.Object {
	object, _ := value.(*jsjson.Object)
	return object
}

func subtitleValue(value any, key string) any {
	object := subtitleObject(value)
	if object == nil {
		return nil
	}
	field, _ := object.Get(key)
	return field
}

func subtitleText(value any, key string) string {
	text, _ := subtitleValue(value, key).(string)
	return text
}

func subtitleStringList(value any, pattern *regexp.Regexp, allowed []string) ([]string, bool) {
	entries, ok := value.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(entries))
	for _, entry := range entries {
		text, ok := entry.(string)
		if !ok || pattern != nil && !pattern.MatchString(text) || allowed != nil && !slices.Contains(allowed, text) {
			return nil, false
		}
		out = append(out, text)
	}
	return out, true
}

type subtitlePaidAvailable struct {
	Available bool   `json:"available"`
	Maximum   string `json:"requestCeilingMaxMicrousd"`
}

type subtitleCapabilities struct {
	Revision  string
	Languages []string
	Methods   []string
	Paid      subtitlePaidAvailable
	DryRun    bool
}

type subtitleCapabilitiesCache struct {
	at     time.Time
	value  subtitleCapabilities
	reason string
}

func readSubtitleCapabilities(reply *jsjson.Object) (subtitleCapabilities, string) {
	var result subtitleCapabilities
	if reply == nil {
		return result, "owner_unavailable"
	}
	if subtitleValue(reply, "ok") != true {
		if reason := subtitleText(reply, "refusal"); subtitleOwnerCode.MatchString(reason) {
			return result, reason
		}
		return result, "owner_unavailable"
	}
	revision := subtitleText(reply, "ownerRevision")
	languages, languageOK := subtitleStringList(subtitleValue(reply, "languages"), subtitleOwnerLanguage, nil)
	methods, methodOK := subtitleStringList(subtitleValue(reply, "methods"), nil, subtitleOwnerMethods)
	dry, dryOK := subtitleValue(reply, "dryRun").(bool)
	paid := subtitleValue(reply, "paid")
	available, availableOK := subtitleValue(paid, "available").(bool)
	maximum := subtitleText(paid, "requestCeilingMaxMicrousd")
	if subtitleValue(reply, "interface") != "scoped-requests-v1" || !bindingDigest.MatchString(revision) ||
		!languageOK || !methodOK || !dryOK || !availableOK || !subtitleOwnerCost.MatchString(maximum) {
		return result, "unsupported_interface"
	}
	return subtitleCapabilities{revision, languages, methods, subtitlePaidAvailable{available, maximum}, dry}, ""
}

func subtitleFields(values ...any) *jsjson.Object {
	object := jsjson.NewObject()
	for i := 0; i < len(values); i += 2 {
		object.Set(values[i].(string), values[i+1])
	}
	return object
}

func subtitleOwnerWire(op mediaproc.SubtitleOperation, values ...any) *jsjson.Object {
	return subtitleFields(append([]any{"protocol", float64(1), "op", string(op)}, values...)...)
}

func (o *subtitleOwnerRoutes) call(ctx context.Context, call mediaproc.SubtitleOwnerCall) mediaproc.SubtitleOwnerOutcome {
	if o.proc == nil {
		return mediaproc.SubtitleOwnerOutcome{}
	}
	return o.proc.Call(ctx, call)
}

func (o *subtitleOwnerRoutes) capabilities(ctx context.Context, force bool) (subtitleCapabilities, string) {
	o.mu.Lock()
	cache := o.cache
	o.mu.Unlock()
	if !force && time.Since(cache.at) < 30*time.Second {
		return cache.value, cache.reason
	}
	outcome := o.call(ctx, mediaproc.SubtitleOwnerCall{
		Operation: mediaproc.SubtitleCapabilities, Request: subtitleOwnerWire(mediaproc.SubtitleCapabilities),
		Timeout: subtitleOwnerShortCall,
	})
	value, reason := readSubtitleCapabilities(outcome.Reply)
	o.mu.Lock()
	o.cache = subtitleCapabilitiesCache{time.Now(), value, reason}
	o.mu.Unlock()
	return value, reason
}

type subtitlePolicy struct {
	State        string `json:"state"`
	Revision     int64  `json:"revision"`
	OwnerChanged bool   `json:"ownerChanged"`
	owner        string
}

func subtitlePolicyOf(q recordingQueries) (subtitlePolicy, error) {
	row, err := firstRow(q, "SELECT * FROM subtitle_owner_policy WHERE id=1")
	if err != nil {
		return subtitlePolicy{}, err
	}
	if row == nil {
		return subtitlePolicy{State: "off"}, nil
	}
	return subtitlePolicy{State: scanText(row, "state"), Revision: int64(api.Number(row["revision"].JS())), owner: scanText(row, "owner_revision")}, nil
}

func (o *subtitleOwnerRoutes) usable(r *api.Request) (subtitleOwnerSetup, subtitleCapabilities, subtitlePolicy, error) {
	setup, problem := o.setup()
	var caps subtitleCapabilities
	var policy subtitlePolicy
	if problem == "not_configured" {
		return setup, caps, policy, api.Fail(404, "Subtitle owner requests are not configured on this server.")
	}
	if problem != "" {
		return setup, caps, policy, api.Fail(503, "The subtitle owner configuration is invalid. Ask the server operator to check it.")
	}
	caps, problem = o.capabilities(r.Context(), false)
	if problem != "" {
		return setup, caps, policy, api.Fail(503, subtitleOwnerUnavailable)
	}
	err := r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		var err error
		policy, err = subtitlePolicyOf(s)
		return err
	})
	if err == nil {
		switch {
		case policy.State != "on":
			err = api.Fail(409, "Subtitle owner requests are turned off.")
		case policy.owner != caps.Revision:
			err = api.Fail(409, "The subtitle owner changed. Review and turn requests on again.")
		case caps.DryRun:
			err = api.Fail(409, "The subtitle owner is in dry-run mode.")
		}
	}
	return setup, caps, policy, err
}

type subtitleStatus struct {
	Configured bool                  `json:"configured"`
	Available  bool                  `json:"available"`
	Reason     *string               `json:"reason"`
	Policy     subtitlePolicy        `json:"policy"`
	Languages  []string              `json:"languages"`
	Methods    []string              `json:"methods"`
	Paid       subtitlePaidAvailable `json:"paid"`
}

func (o *subtitleOwnerRoutes) status(r *api.Request) (api.Response, error) {
	_, reason := o.setup()
	status := subtitleStatus{Configured: reason != "not_configured", Languages: []string{}, Methods: []string{}, Paid: subtitlePaidAvailable{false, "0"}}
	err := r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		var err error
		status.Policy, err = subtitlePolicyOf(s)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if reason != "" {
		status.Reason = &reason
		return subtitleOwnerJSON(status, 200), nil
	}
	caps, reason := o.capabilities(r.Context(), true)
	if err := r.Read(subtitleOwnerAdmin); err != nil {
		return api.Response{}, err
	}
	if reason != "" {
		status.Reason = &reason
		return subtitleOwnerJSON(status, 200), nil
	}
	status.Available = !caps.DryRun
	if caps.DryRun {
		value := "owner_dry_run"
		status.Reason = &value
	}
	status.Policy.OwnerChanged = status.Policy.State == "on" && status.Policy.owner != caps.Revision
	status.Languages, status.Methods, status.Paid = caps.Languages, caps.Methods, caps.Paid
	return subtitleOwnerJSON(status, 200), nil
}

func (o *subtitleOwnerRoutes) lockPath(setup subtitleOwnerSetup, id string) string {
	return filepath.Join(setup.state, "locks", id+".lock")
}
