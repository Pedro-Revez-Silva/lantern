package routes

import (
	"fmt"
	"math"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

const JobEventExportGroup = "job-event-export"
const exportFilterMessage = "Choose a valid job type and status. This export accepts only those two filters."
const exportUnreadable = "A stored background job or event could not be read safely, so nothing was downloaded. The jobs list is unaffected."

var exportKinds = []string{"acquire", "library", "iptv"}
var exportStates = []string{"queued", "running", "waiting", "retry", "review", "completed", "failed", "cancelled"}
var exportEventKinds = []string{"started", "recovered", "retry", "queued", "waiting", "review", "completed", "failed", "cancelled"}
var exportTitleID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)

const exportVisibleJobs = `WITH visible AS (
  SELECT j.id,j.kind,j.title_id,j.state,j.attempts,j.next_at,j.updated_at
  FROM background_jobs j LEFT JOIN titles t ON t.id=j.title_id
  WHERE (?1 IS NULL OR j.kind=?1) AND (?2 IS NULL OR j.state=?2)
    AND (j.title_id IS NULL OR (t.id IS NOT NULL
      AND (?3 IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?3)))))`

type exportFilters struct {
	Kind         *string `json:"kind"`
	CurrentState *string `json:"currentState"`
}

type exportJob struct {
	ID                    string `json:"id"`
	Kind                  string `json:"kind"`
	TitleID               any    `json:"titleId"`
	CurrentState          string `json:"currentState"`
	CurrentStateUpdatedAt any    `json:"currentStateUpdatedAt"`
	NextCheckAt           any    `json:"nextCheckAt"`
	Attempts              int64  `json:"attempts"`
	EventCount            int    `json:"eventCount"`
}

type jobExportEvent struct {
	ID        string `json:"id"`
	JobID     string `json:"jobId"`
	EventKind string `json:"eventKind"`
	At        string `json:"at"`
}

func jobEventExportRoutes() []api.Route {
	return []api.Route{operatorPreflight(JobEventExportGroup, "manage/job-event-export", false), {
		Group: JobEventExportGroup, Method: "*", Path: "manage/job-event-export", NotReady: "job event export awaits parity review",
		Tables: []store.Table{
			{Name: "background_jobs", Columns: []string{"id", "kind", "title_id", "state", "attempts", "next_at", "updated_at"}},
			{Name: "background_events", Columns: []string{"id", "job_id", "kind", "at"}},
			{Name: "titles", Columns: []string{"id", "age_rating"}},
		},
		MatchPath: operatorAPIMethod, Handle: jobEventExport,
	}}
}

func requireJobEventAdmin(s *api.Scope, demoMessage string) error {
	if s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, demoMessage)
	}
	_, err := s.RequireAdministrator()
	return err
}

func jobEventExport(r *api.Request) (api.Response, error) {
	if err := jobEventExportFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	if r.HTTP.Method != http.MethodGet {
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	var filters exportFilters
	var result *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if r.Profile.AccountID != s.Profile.AccountID || !reflect.DeepEqual(r.Profile.AgeLimit, s.Profile.AgeLimit) {
			return api.Fail(409, "Your profile or its access changed. Choose your profile again, then retry.")
		}
		if err := requireJobEventAdmin(s, "Demo profiles cannot export job events. Use a native administrator."); err != nil {
			return err
		}
		var err error
		filters, err = readExportFilters(r.QueryPairs())
		if err != nil {
			return err
		}
		result, err = buildJobExport(s, filters)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	payload, err := jsjson.Marshal(result)
	if err != nil {
		return api.Response{}, err
	}
	const maxMiB = 32
	const MiB = 1048576
	if len(payload) > maxMiB*MiB {
		return api.Response{}, api.Fail(413, fmt.Sprintf(
			"This job event export would be %d MB, more than the %d MB this server sends in one file. Nothing was downloaded. Choose a job type or status to export fewer.",
			(len(payload)+MiB-1)/MiB, maxMiB))
	}
	return api.Response{Status: 200, Payload: payload, ContentType: "application/json; charset=utf-8",
		Disposition: `attachment; filename="lantern-job-event-timeline.json"`, CacheControl: "private, no-store"}, nil
}

func readExportFilters(query []api.QueryPair) (exportFilters, error) {
	var filters exportFilters
	seen := map[string]bool{}
	for _, pair := range query {
		if seen[pair.Key] {
			return filters, api.Fail(400, exportFilterMessage)
		}
		seen[pair.Key] = true
		value := pair.Value
		switch pair.Key {
		case "kind":
			if value == "" {
				continue
			}
			if !slices.Contains(exportKinds, value) {
				return filters, api.Fail(400, exportFilterMessage)
			}
			filters.Kind = &value
		case "state":
			if value == "" {
				continue
			}
			if !slices.Contains(exportStates, value) {
				return filters, api.Fail(400, exportFilterMessage)
			}
			filters.CurrentState = &value
		default:
			return filters, api.Fail(400, exportFilterMessage)
		}
	}
	return filters, nil
}

func exportTooLarge(found, limit int, singular, plural string) error {
	if found == 1 {
		plural = singular
	}
	return api.Fail(413, fmt.Sprintf("These filters match %s %s, more than the %s this server exports in one file. Nothing was downloaded. Choose a job type or status to export fewer.",
		jobExportCount(found), plural, jobExportCount(limit)))
}

func jobExportCount(n int) string {
	if n < 1000 {
		return strconv.Itoa(n)
	}
	return jobExportCount(n/1000) + fmt.Sprintf(",%03d", n%1000)
}

func buildJobExport(s *api.Scope, filters exportFilters) (*jsjson.Object, error) {
	const maxJobs, maxEvents = 20000, 50000
	values := []any{filters.Kind, filters.CurrentState, s.Profile.AgeLimit}
	var jobCount, eventCount int
	err := s.QueryRow(exportVisibleJobs+` SELECT (SELECT COUNT(*) FROM visible),
		(SELECT COUNT(*) FROM background_events e JOIN visible v ON v.id=e.job_id)`, values...).Scan(&jobCount, &eventCount)
	if err != nil {
		return nil, err
	}
	if jobCount > maxJobs {
		return nil, exportTooLarge(jobCount, maxJobs, "job", "jobs")
	}
	if eventCount > maxEvents {
		return nil, exportTooLarge(eventCount, maxEvents, "event", "events")
	}
	eventRows, err := scanRows(s, exportVisibleJobs+` SELECT e.id,e.job_id,e.kind,e.at FROM background_events e
		JOIN visible v ON v.id=e.job_id ORDER BY e.at ASC,e.id ASC LIMIT ?4`, append(values, maxEvents+1)...)
	if err != nil {
		return nil, err
	}
	eventCounts := map[string]int{}
	events := make([]jobExportEvent, 0, len(eventRows))
	for _, row := range eventRows {
		event, err := readExportEvent(row)
		if err != nil {
			return nil, err
		}
		events = append(events, event)
		eventCounts[event.JobID]++
	}
	jobRows, err := scanRows(s, exportVisibleJobs+` SELECT * FROM visible ORDER BY updated_at DESC,id DESC LIMIT ?4`, append(values, maxJobs+1)...)
	if err != nil {
		return nil, err
	}
	jobs := make([]exportJob, 0, len(jobRows))
	countedEvents := 0
	for _, row := range jobRows {
		job, err := readExportJob(row, eventCounts[scanText(row, "id")])
		if err != nil {
			return nil, err
		}
		jobs = append(jobs, job)
		countedEvents += job.EventCount
	}
	if len(jobs) != jobCount || len(events) != eventCount || countedEvents != eventCount {
		return nil, api.Fail(500, "Background jobs changed while they were being read. Nothing was downloaded.")
	}
	at, err := jsdate.ISOString(float64(s.Now()))
	if err != nil {
		return nil, err
	}
	return jobExportDocument(filters, s.Profile.AgeLimit, at, jobs, events), nil
}

func jobExportDocument(filters exportFilters, ageLimit any, at string, jobs []exportJob, events []jobExportEvent) *jsjson.Object {
	kind := "jobs of every type"
	if filters.Kind != nil {
		kind = *filters.Kind + " jobs"
	}
	state := " in every current status"
	if filters.CurrentState != nil {
		state = " whose current status is " + *filters.CurrentState
	}
	excludedTitles := "Acquisition jobs for titles that no longer exist."
	if ageLimit != nil {
		excludedTitles = "Acquisition jobs for titles rated above " + api.JSString(ageLimit) +
			", without a rating or no longer existing, under this profile’s age limit."
	}
	included := []string{
		"Stored events of " + kind + state + ".",
		"Each job’s opaque identifier, type, title identifier (acquisition only), current status, attempt count and schedule as of this export.",
		"Each stored event’s opaque identifier, job, recorded kind and time. An event kind is what happened then; it is not the job’s current status.",
	}
	excluded := []string{
		"Event and job messages and other free-text diagnostics; they stay in the jobs list in Lantern.",
		"Job targets, payloads, signatures, download or release details, provider addresses and hashes, worker leases and owners.",
		"Which administrator or profile caused an event, accounts, devices, sessions, file names and paths, and anyone’s viewing history.",
		"Events already removed by job event retention. They cannot be recovered, and this file is not a backup: Lantern cannot import or restore it.",
		excludedTitles,
	}
	scope := jsjson.NewObject()
	scope.Set("filters", filters)
	scope.Set("ageLimit", ageLimit)
	scope.Set("included", included)
	scope.Set("excluded", excluded)
	out := jsjson.NewObject()
	out.Set("format", "lantern.job-event-timeline")
	out.Set("schemaVersion", 1)
	out.Set("exportedAt", at)
	out.Set("complete", true)
	out.Set("backup", false)
	out.Set("scope", scope)
	out.Set("units", struct {
		Timestamps string `json:"timestamps"`
		Attempts   string `json:"attempts"`
	}{"UTC ISO 8601", "count"})
	out.Set("order", struct {
		Jobs   string `json:"jobs"`
		Events string `json:"events"`
	}{"currentStateUpdatedAt DESC, id DESC", "at ASC, id ASC"})
	out.Set("counts", struct {
		Jobs   int `json:"jobs"`
		Events int `json:"events"`
	}{len(jobs), len(events)})
	out.Set("jobs", jobs)
	out.Set("events", events)
	return out
}

func readExportJob(row media.Row, events int) (exportJob, error) {
	id, kind, state := scanText(row, "id"), scanText(row, "kind"), scanText(row, "state")
	attempts, number := row["attempts"].JS().(float64)
	title := row["title_id"]
	if !jobID.MatchString(id) || !slices.Contains(exportKinds, kind) || !slices.Contains(exportStates, state) ||
		!number || attempts < 0 || attempts > 1<<53-1 || math.Trunc(attempts) != attempts ||
		!title.IsNull() && !exportTitleID.MatchString(scanText(row, "title_id")) {
		return exportJob{}, api.Fail(500, exportUnreadable)
	}
	updated, err := exportInstant(row["updated_at"], true)
	if err != nil {
		return exportJob{}, err
	}
	var next any
	if slices.Contains([]string{"queued", "waiting", "retry"}, state) {
		next, err = exportInstant(row["next_at"], true)
		if err != nil {
			return exportJob{}, err
		}
	}
	return exportJob{id, kind, title.JS(), state, updated, next, int64(attempts), events}, nil
}

func readExportEvent(row media.Row) (jobExportEvent, error) {
	id, job, kind := scanText(row, "id"), scanText(row, "job_id"), scanText(row, "kind")
	if !jobID.MatchString(id) || !jobID.MatchString(job) || !slices.Contains(exportEventKinds, kind) {
		return jobExportEvent{}, api.Fail(500, exportUnreadable)
	}
	at, err := exportInstant(row["at"], false)
	if err != nil {
		return jobExportEvent{}, err
	}
	return jobExportEvent{id, job, kind, at.(string)}, nil
}

func exportInstant(value store.Value, optional bool) (any, error) {
	at, ok := value.JS().(float64)
	if !ok || at < 0 || math.Trunc(at) != at {
		return nil, api.Fail(500, exportUnreadable)
	}
	if optional && at == 0 {
		return nil, nil
	}
	iso, err := jsdate.ISOString(at)
	if err != nil {
		return nil, api.Fail(500, exportUnreadable)
	}
	return iso, nil
}
