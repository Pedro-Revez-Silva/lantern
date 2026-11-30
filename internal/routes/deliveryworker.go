package routes

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const (
	runtimeKey         = "notification_delivery_runtime"
	webhookText        = "A Lantern notification is available."
	webhookTestText    = "This is a Lantern test alert."
	ntfyMaximumBytes   = 16 * 1024
	outcomeTimedOut    = "Timed out; the recipient may have received it. Retrying with the same delivery ID."
	outcomeUnreached   = "Could not reach the recipient."
	outcomeUnconfirmed = "The recipient did not confirm publication; it may have received the alert."
)

var (
	ntfyMessageID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	jsonType      = regexp.MustCompile(`(?i)^application/json(?:\s*;|$)`)
	digitsOnly    = regexp.MustCompile(`^\d+$`)
	errTopic      = errors.New("routes: the ntfy server acknowledged another topic")
	errBrotli     = errors.New("routes: a brotli-encoded acknowledgement cannot be decoded without a brotli decoder")
)

type DeliveryWorker struct {
	mu      sync.Mutex
	running chan struct{}
	again   bool
	ctx     context.Context
	kernel  *api.Kernel
	config  delivery.Config
	media   media.Options
	owner   string
	logger  *slog.Logger
	client  *http.Client
	wake    chan struct{}
}

type attemptResult struct {
	kind    string
	status  int
	outcome string
	after   *float64
}

func trustedRoots(logger *slog.Logger, lookup func(string) (string, bool)) *x509.CertPool {
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	path, ok := lookup("NODE_EXTRA_CA_CERTS")
	if !ok || path == "" {
		return pool
	}
	raw, err := os.ReadFile(path)
	if err == nil && !pool.AppendCertsFromPEM(raw) {
		err = errors.New("no certificate could be read")
	}
	if err != nil {
		logger.Warn("Ignoring extra certs from NODE_EXTRA_CA_CERTS, load failed", "file", path, "error", err)
	}
	return pool
}

func deliveryClient(roots *x509.CertPool) *http.Client {
	dialer := &net.Dialer{KeepAlive: 30 * time.Second}
	return &http.Client{
		Transport: &http.Transport{
			Proxy:               nil,
			DialContext:         dialer.DialContext,
			TLSClientConfig:     &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
			TLSNextProto:        map[string]func(string, *tls.Conn) http.RoundTripper{},
			DisableCompression:  true,
			MaxIdleConnsPerHost: 2,
			IdleConnTimeout:     4 * time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func NewDeliveryWorker(kernel *api.Kernel, env nodeenv.Options, logger *slog.Logger, lookup func(string) (string, bool), timing delivery.Timing) *DeliveryWorker {
	options := env.Notification.Options()
	options.Timing = timing
	return &DeliveryWorker{kernel: kernel, config: delivery.Resolve(options), media: env.Media, owner: newID(), logger: logger,
		client: deliveryClient(trustedRoots(logger, lookup)), wake: deliveryWake}
}

func (d *DeliveryWorker) tablesReady(ctx context.Context) bool {
	err := d.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		var n store.Value
		if err := b.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('notification_deliveries','notification_delivery_profiles','settings')").Scan(&n); err != nil {
			return err
		}
		if api.Number(n.JS()) != 3 {
			return sql.ErrNoRows
		}
		return nil
	})
	return err == nil
}

var activeDelivery struct {
	sync.Mutex
	worker *DeliveryWorker
}

func (d *DeliveryWorker) Run(ctx context.Context) {
	for !d.tablesReady(ctx) {
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
	if !d.start(ctx) {
		return
	}
	d.mu.Lock()
	d.ctx = ctx
	d.mu.Unlock()
	activeDelivery.Lock()
	activeDelivery.worker = d
	activeDelivery.Unlock()
	defer func() {
		activeDelivery.Lock()
		activeDelivery.worker = nil
		activeDelivery.Unlock()
	}()
	ticker := time.NewTicker(time.Duration(d.config.IntervalMs) * time.Millisecond)
	defer ticker.Stop()
	d.Wake()
	for {
		select {
		case <-ctx.Done():
			d.mu.Lock()
			running := d.running
			d.mu.Unlock()
			if running != nil {
				<-running
			}
			return
		case <-ticker.C:
			d.Wake()
		case <-d.wake:
			d.Wake()
		}
	}
}

func (d *DeliveryWorker) Wake() {
	d.mu.Lock()
	if d.ctx == nil || d.ctx.Err() != nil {
		d.mu.Unlock()
		return
	}
	if d.running != nil {
		d.again = true
		d.mu.Unlock()
		return
	}
	ctx := d.ctx
	finish := make(chan func() error, 1)
	running := make(chan struct{})
	d.running = running
	if !d.kernel.Go(func(context.Context) {
		err := (<-finish)()
		if err != nil && ctx.Err() == nil {
			d.logger.Warn("notification delivery pass failed", "error", err)
		}
		d.mu.Lock()
		d.running = nil
		again := d.again
		d.again = false
		close(running)
		d.mu.Unlock()
		if again {
			d.Wake()
		}
	}) {
		d.running = nil
		d.mu.Unlock()
		return
	}
	d.mu.Unlock()
	finish <- d.begin(ctx)
}

func (d *DeliveryWorker) begin(ctx context.Context) func() error {
	if err := d.enqueuePass(ctx); err != nil {
		return func() error { return err }
	}
	due, err := d.due(ctx)
	if err != nil || len(due) == 0 {
		return func() error { return err }
	}
	first, err := d.claim(ctx, due[0])
	if err != nil {
		return func() error { return err }
	}
	return func() error {
		if err := d.send(ctx, first); err != nil {
			return err
		}
		for _, id := range due[1:] {
			if ctx.Err() != nil {
				return nil
			}
			if err := d.deliver(ctx, id); err != nil {
				return err
			}
		}
		return nil
	}
}

func remember(b *api.Background, value string) error {
	_, err := b.Exec("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", runtimeKey, value)
	return err
}

func (d *DeliveryWorker) start(ctx context.Context) bool {
	for ctx.Err() == nil {
		runnable, err := d.initialize(ctx)
		if err == nil {
			return runnable
		}
		if ctx.Err() != nil {
			break
		}
		d.logger.Warn("notification delivery could not start; will retry", "error", err)
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
	return false
}

func (d *DeliveryWorker) initialize(ctx context.Context) (bool, error) {
	switch {
	case d.config.Outside:
		d.logger.Warn("notification delivery holds alerts: lanternd cannot check the destination address exactly as Node does", "transport", d.config.Transport)
		err := d.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
			_, err := b.Exec("UPDATE notification_deliveries SET state='held',lease_owner=NULL,lease_until=0,outcome=?,updated_at=? WHERE state IN ('queued','retry','sending')", outcomeHeldOutside, b.Now())
			return err
		})
		return false, err
	case !d.config.Ready():
		d.logger.Info("notification delivery is off on this server", "state", d.config.State)
		err := d.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
			if _, err := b.Exec("UPDATE notification_deliveries SET state='cancelled',lease_owner=NULL,lease_until=0,outcome='Delivery was turned off on the server.',updated_at=? WHERE state IN "+deliveryUnsent, b.Now()); err != nil {
				return err
			}
			return remember(b, "off")
		})
		return false, err
	}
	var previous store.Value
	var enabled []string
	err := d.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		_, err := b.Exec("UPDATE notification_deliveries SET state='held',lease_owner=NULL,lease_until=0,outcome=?,updated_at=? WHERE state IN ('queued','retry','sending') AND fingerprint<>?", outcomeHeldDestination, b.Now(), d.config.Fingerprint)
		if err != nil {
			return err
		}
		if err := b.QueryRow("SELECT value FROM settings WHERE key=?", runtimeKey).Scan(&previous); err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		rows, err := b.Query("SELECT profile_id FROM notification_delivery_profiles WHERE enabled=1")
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			enabled = append(enabled, id)
		}
		return rows.Err()
	})
	if err != nil {
		return false, err
	}
	if previous.JS() != any("on") {
		for _, profileID := range enabled {
			if err := d.baseline(ctx, profileID); err != nil {
				return false, err
			}
		}
	}
	if err := d.kernel.BackgroundWrite(ctx, func(b *api.Background) error { return remember(b, "on") }); err != nil {
		return false, err
	}
	d.logger.Info("notification delivery runs in lanternd", "transport", d.config.Transport, "host", d.config.Host, "interval_ms", d.config.IntervalMs)
	return true, nil
}

func (d *DeliveryWorker) materializeFor(ctx context.Context, profile api.Profile) error {
	return d.kernel.BackgroundWrite(ctx, func(b *api.Background) error { return materialize(b.As(profile), d.media) })
}

func (d *DeliveryWorker) baseline(ctx context.Context, profileID string) error {
	var profile api.Profile
	var live bool
	err := d.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		profile, live, err = b.LiveProfile(profileID)
		return err
	})
	if err != nil {
		return err
	}
	if !live {
		return d.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
			return optOutProfile(b.As(api.Profile{ID: profileID}), profileID, messageProfileDisabled, outcomeProfileGone, b.Now())
		})
	}
	if err := d.materializeFor(ctx, profile); err != nil {
		return err
	}
	return d.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		cursor, watermark, err := baselineValues(b.As(profile), profileID)
		if err != nil {
			return err
		}
		_, err = b.Exec("UPDATE notification_delivery_profiles SET notification_cursor=?,event_watermark=?,revision=revision+1,updated_at=? WHERE profile_id=?", cursor, watermark, b.Now(), profileID)
		return err
	})
}

func (d *DeliveryWorker) Pass(ctx context.Context) error {
	if err := d.enqueuePass(ctx); err != nil {
		return err
	}
	return d.sendPass(ctx)
}

func (d *DeliveryWorker) enqueuePass(ctx context.Context) error {
	var profiles []string
	err := d.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		rows, err := scanAll(&b.As(api.Profile{}).Scope, "SELECT profile_id FROM notification_delivery_profiles WHERE enabled=1 ORDER BY scanned_at,profile_id LIMIT ?", deliveryProfilesPass)
		for _, row := range rows {
			profiles = append(profiles, api.JSString(row["profile_id"].JS()))
		}
		return err
	})
	if err != nil {
		return err
	}
	for _, profileID := range profiles {
		if ctx.Err() != nil {
			return nil
		}
		var profile api.Profile
		var live bool
		if err := d.kernel.BackgroundRead(ctx, func(b *api.Background) error {
			var err error
			profile, live, err = b.LiveProfile(profileID)
			return err
		}); err != nil {
			return err
		}
		if !live {
			if err := d.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
				return optOutProfile(b.As(api.Profile{ID: profileID}), profileID, messageProfileDisabled, outcomeProfileGone, b.Now())
			}); err != nil {
				return err
			}
			continue
		}
		_ = d.materializeFor(ctx, profile)
		if err := d.enqueueProfile(ctx, profile); err != nil {
			return err
		}
	}
	return nil
}

func (d *DeliveryWorker) enqueueProfile(ctx context.Context, profile api.Profile) error {
	return d.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		w := b.As(profile)
		pref, err := deliveryPreference(&w.Scope, profile.ID)
		if err != nil || !pref.found || !pref.enabled.Truthy() {
			return err
		}
		var mine, everyone store.Value
		if err := w.QueryRow("SELECT COUNT(*) n FROM notification_deliveries WHERE state IN ('queued','retry','sending') AND profile_id=?", profile.ID).Scan(&mine); err != nil {
			return err
		}
		if err := w.QueryRow("SELECT COUNT(*) n FROM notification_deliveries WHERE state IN ('queued','retry','sending') ").Scan(&everyone); err != nil {
			return err
		}
		room := math.Min(deliveryProfileBacklog-api.Number(mine.JS()), deliveryGlobalBacklog-api.Number(everyone.JS()))
		if room <= 0 {
			return nil
		}
		cursor := pref.cursor.JS()
		rows, err := scanAll(&w.Scope, "SELECT n.rowid seq,n.id,n.title_id,n.kind,n.event_key,n.read_at,t.age_rating FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id=? AND n.rowid>? ORDER BY n.rowid LIMIT ?",
			profile.ID, cursor, deliveryScanPerProfile)
		if err != nil {
			return err
		}
		for _, n := range rows {
			if room <= 0 {
				break
			}
			cursor = n["seq"].JS()
			if n["kind"].JS() == any("request") {
				quiet, err := scanAll(&w.Scope, "SELECT 1 FROM request_events WHERE id=? AND rowid<=?", n["event_key"].JS(), pref.watermark.JS())
				if err != nil {
					return err
				}
				if len(quiet) > 0 {
					continue
				}
			}
			if n["read_at"].Truthy() {
				continue
			}
			visible, err := w.VisibleRow(n["title_id"].JS(), n["id"].JS(), n["age_rating"])
			if err != nil {
				return err
			}
			if !visible {
				continue
			}
			now := w.Now()
			result, err := w.Exec("INSERT OR IGNORE INTO notification_deliveries (id,profile_id,notification_id,kind,source_key,state,fingerprint,next_at,occurred_at,created_at,updated_at,outcome) VALUES (?,?,?,'notification',?,'queued',?,?,?,?,?,'Waiting to send.')",
				newID(), profile.ID, n["id"].JS(), n["id"].JS(), d.config.Fingerprint, now, now, now, now)
			if err != nil {
				return err
			}
			if changed, _ := result.RowsAffected(); changed > 0 {
				room--
			}
		}
		_, err = w.Exec("UPDATE notification_delivery_profiles SET notification_cursor=?,scanned_at=? WHERE profile_id=? AND revision=? AND enabled=1", cursor, w.Now(), profile.ID, pref.revision.JS())
		return err
	})
}

func (d *DeliveryWorker) due(ctx context.Context) ([]string, error) {
	var due []string
	err := d.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		now := b.Now()
		rows, err := scanAll(&b.As(api.Profile{}).Scope, "SELECT id FROM notification_deliveries WHERE (state IN ('queued','retry') AND next_at<=?) OR (state='sending' AND lease_until<=?) ORDER BY next_at,created_at,rowid LIMIT ?", now, now, deliverySendsPerPass)
		for _, row := range rows {
			due = append(due, api.JSString(row["id"].JS()))
		}
		return err
	})
	return due, err
}

func (d *DeliveryWorker) sendPass(ctx context.Context) error {
	due, err := d.due(ctx)
	if err != nil {
		return err
	}
	for _, id := range due {
		if ctx.Err() != nil {
			return nil
		}
		if err := d.deliver(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

type claimedDelivery struct {
	id, kind   string
	attempts   float64
	occurredAt any
}

func (d *DeliveryWorker) verdict(w *api.Writing, row map[string]store.Value) (string, string, error) {
	profileID := api.JSString(row["profile_id"].JS())
	pref, err := deliveryPreference(&w.Scope, profileID)
	if err != nil {
		return "", "", err
	}
	if !pref.found || !pref.enabled.Truthy() {
		return "cancelled", outcomeTurnedOff, nil
	}
	profile, live, err := w.LiveProfile(profileID)
	if err != nil {
		return "", "", err
	}
	if !live {
		return "cancelled", outcomeProfileGone, nil
	}
	if row["kind"].JS() == any("notification") {
		scope := w.As(profile)
		n, err := scanAll(&scope.Scope, "SELECT n.title_id,n.read_at,t.age_rating FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.id=? AND n.profile_id=?", row["notification_id"].JS(), profileID)
		if err != nil {
			return "", "", err
		}
		visible := false
		if len(n) > 0 {
			if visible, err = scope.Visible(n[0]["title_id"].JS(), n[0]["age_rating"]); err != nil {
				return "", "", err
			}
		}
		if !visible {
			return "cancelled", "This notification is no longer available to the profile.", nil
		}
		if n[0]["read_at"].Truthy() {
			return "cancelled", "Already read in Lantern.", nil
		}
	}
	if row["fingerprint"].JS() != any(d.config.Fingerprint) {
		return "held", outcomeHeldDestination, nil
	}
	if attempts := api.Number(row["attempts"].JS()); row["state"].JS() == any("sending") && attempts >= d.config.MaxAttempts {
		return "dead", "The outcome of the last attempt is unknown. Gave up after " + api.JSString(attempts) + " attempts.", nil
	}
	return "", "", nil
}

func (d *DeliveryWorker) claim(ctx context.Context, id string) (*claimedDelivery, error) {
	var claimed *claimedDelivery
	err := d.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		now := b.Now()
		w := b.As(api.Profile{})
		rows, err := scanAll(&w.Scope, "SELECT * FROM notification_deliveries WHERE id=?", id)
		if err != nil || len(rows) == 0 {
			return err
		}
		row := rows[0]
		state := row["state"].JS()
		due := (state == any("queued") || state == any("retry")) && api.Number(row["next_at"].JS()) <= float64(now) ||
			state == any("sending") && api.Number(row["lease_until"].JS()) <= float64(now)
		if !due {
			return nil
		}
		stop, outcome, err := d.verdict(w, row)
		if err != nil {
			return err
		}
		if stop != "" {
			_, err := b.Exec("UPDATE notification_deliveries SET state=?,outcome=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE id=?", stop, outcome, now, id)
			return err
		}
		if _, err := b.Exec("UPDATE notification_deliveries SET state='sending',lease_owner=?,lease_until=?,attempts=attempts+1,outcome='Sending.',updated_at=? WHERE id=?", d.owner, float64(now)+d.config.LeaseMs, now, id); err != nil {
			return err
		}
		claimed = &claimedDelivery{id: id, kind: api.JSString(row["kind"].JS()), attempts: api.Number(row["attempts"].JS()) + 1, occurredAt: row["occurred_at"].JS()}
		return nil
	})
	return claimed, err
}

func (d *DeliveryWorker) deliver(ctx context.Context, id string) error {
	claimed, err := d.claim(ctx, id)
	if err != nil {
		return err
	}
	return d.send(ctx, claimed)
}

func (d *DeliveryWorker) send(ctx context.Context, claimed *claimedDelivery) error {
	if claimed == nil {
		return nil
	}
	result, err := d.attempt(ctx, claimed)
	if err != nil {
		return err
	}
	if result == nil {
		return nil
	}
	state, outcome, next := "", "", float64(0)
	now := float64(d.kernel.Now())
	switch {
	case result.kind == "delivered":
		state, outcome = "delivered", "Delivered (HTTP "+strconv.Itoa(result.status)+")."
	case result.kind == "dead":
		state, outcome = "dead", result.outcome
	case claimed.attempts >= d.config.MaxAttempts:
		state, outcome = "dead", result.outcome+" Gave up after "+api.JSString(claimed.attempts)+" attempts."
	default:
		after := 0.0
		if result.after != nil {
			after = *result.after
		}
		backoff := math.Min(d.config.RetryMaxMs, math.Max(d.config.RetryBaseMs*math.Pow(2, claimed.attempts-1), after))
		state, outcome, next = "retry", result.outcome+" Will retry.", now+backoff
	}
	if state != "delivered" {
		d.logger.Warn("notification delivery attempt failed", "host", d.config.Host, "state", state, "attempt", claimed.attempts, "result", result.class())
	}
	if units := jsstring.Units(outcome); len(units) > 300 {
		outcome = jsstring.FromUnits(units[:300])
	}
	persist := func(b *api.Background) error {
		_, err := b.Exec("UPDATE notification_deliveries SET state=?,outcome=?,next_at=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE id=? AND state='sending' AND lease_owner=?",
			state, outcome, next, now, claimed.id, d.owner)
		return err
	}
	for {
		stopping := ctx.Err() != nil
		err := d.kernel.BackgroundWrite(context.WithoutCancel(ctx), persist)
		if err == nil || stopping || errors.Is(err, store.ErrClosed) {
			return err
		}
		d.logger.Warn("notification delivery could not save the attempt outcome; will retry", "error", err)
		select {
		case <-ctx.Done():
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (r attemptResult) class() string {
	if r.status != 0 {
		return "HTTP " + strconv.Itoa(r.status)
	}
	return r.outcome
}

type webhookPayload struct {
	Version    int                     `json:"version"`
	ID         string                  `json:"id"`
	Kind       string                  `json:"kind"`
	OccurredAt string                  `json:"occurredAt"`
	Text       string                  `json:"text"`
	Link       jsjson.Optional[string] `json:"link"`
}

func (d *DeliveryWorker) request(ctx context.Context, c *claimedDelivery, text string) (*http.Request, error) {
	var body []byte
	headers := [][2]string{}
	if d.config.Transport == "ntfy" {
		body = []byte(text)
		headers = append(headers, [2]string{"Content-Type", "text/plain; charset=utf-8"}, [2]string{"User-Agent", "Lantern-Alerts/1"},
			[2]string{"Authorization", "Bearer " + d.config.Secret}, [2]string{"X-Lantern-Delivery", c.id}, [2]string{"X-Sequence-ID", "lantern-" + c.id})
		if d.config.Link != nil {
			headers = append(headers, [2]string{"X-Click", *d.config.Link})
		}
	} else {
		occurred, err := jsdate.ISOString(api.Number(c.occurredAt))
		if err != nil {
			return nil, err
		}
		payload := webhookPayload{Version: 1, ID: c.id, Kind: c.kind, OccurredAt: occurred, Text: text}
		if d.config.Link != nil {
			payload.Link = jsjson.Some(*d.config.Link)
		}
		if body, err = jsjson.Marshal(payload); err != nil {
			return nil, err
		}
		timestamp := strconv.FormatInt(int64(math.Floor(float64(d.kernel.Now())/1000)), 10)
		mac := hmac.New(sha256.New, []byte(d.config.Secret))
		mac.Write([]byte(timestamp + "." + c.id + "." + string(body)))
		headers = append(headers, [2]string{"Content-Type", "application/json"}, [2]string{"User-Agent", "Lantern-Webhook/1"},
			[2]string{"X-Lantern-Delivery", c.id}, [2]string{"X-Lantern-Timestamp", timestamp}, [2]string{"X-Lantern-Signature", "v1=" + hex.EncodeToString(mac.Sum(nil))})
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.config.URL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	headers = append(headers, [2]string{"Connection", "keep-alive"}, [2]string{"Accept", "*/*"}, [2]string{"Accept-Language", "*"}, [2]string{"Sec-Fetch-Mode", "cors"},
		[2]string{"Pragma", "no-cache"}, [2]string{"Cache-Control", "no-cache"}, [2]string{"Accept-Encoding", "br, gzip, deflate"})
	for _, h := range headers {
		req.Header.Set(h[0], h[1])
	}
	return req, nil
}

func (d *DeliveryWorker) attempt(ctx context.Context, c *claimedDelivery) (*attemptResult, error) {
	text := webhookText
	if c.kind == "test" {
		text = webhookTestText
	}
	timeout, cancel := context.WithTimeout(ctx, time.Duration(d.config.TimeoutMs)*time.Millisecond)
	defer cancel()
	req, err := d.request(timeout, c, text)
	if err != nil {
		return nil, err
	}
	response, err := d.client.Do(req)
	if err != nil {
		switch {
		case ctx.Err() != nil:
			return nil, nil
		case errors.Is(timeout.Err(), context.DeadlineExceeded):
			return &attemptResult{kind: "retry", outcome: outcomeTimedOut}, nil
		}
		return &attemptResult{kind: "retry", outcome: outcomeUnreached}, nil
	}
	defer response.Body.Close()
	status := response.StatusCode
	if status >= 200 && status < 300 && d.config.Transport == "ntfy" {
		confirmed, err := d.acknowledged(response, text)
		if errors.Is(err, errTopic) {
			return &attemptResult{kind: "dead", outcome: "The recipient acknowledged another ntfy topic. Correct the server base address and topic before sending again."}, nil
		}
		if confirmed {
			return &attemptResult{kind: "delivered", status: status}, nil
		}
		if ctx.Err() != nil {
			return nil, nil
		}
		return &attemptResult{kind: "retry", outcome: outcomeUnconfirmed}, nil
	}
	switch {
	case status >= 200 && status < 300:
		return &attemptResult{kind: "delivered", status: status}, nil
	case status >= 300 && status < 400:
		return &attemptResult{kind: "dead", status: status, outcome: "Redirect refused. The recipient must answer directly."}, nil
	case status == 408 || status == 425 || status == 429 || status >= 500:
		return &attemptResult{kind: "retry", status: status, outcome: "The recipient answered HTTP " + strconv.Itoa(status) + ".", after: retryAfter(response.Header.Values("Retry-After"), d.kernel.Now())}, nil
	}
	return &attemptResult{kind: "dead", status: status, outcome: "The recipient rejected the alert (HTTP " + strconv.Itoa(status) + ")."}, nil
}

func retryAfter(values []string, now int64) *float64 {
	value := strings.Join(values, ", ")
	if value == "" {
		return nil
	}
	if seconds := api.Number(value); !math.IsNaN(seconds) && !math.IsInf(seconds, 0) && seconds >= 0 {
		ms := seconds * 1000
		return &ms
	}
	at, err := http.ParseTime(value)
	if err != nil {
		return nil
	}
	ms := math.Max(0, float64(at.UnixMilli()-now))
	return &ms
}

func decodedBody(response *http.Response) (io.Reader, error) {
	var reader io.Reader = response.Body
	for _, coding := range strings.Split(response.Header.Get("Content-Encoding"), ",") {
		switch strings.ToLower(strings.TrimSpace(coding)) {
		case "gzip", "x-gzip":
			gz, err := gzip.NewReader(reader)
			if err != nil {
				return nil, err
			}
			reader = gz
		case "br":
			return nil, errBrotli
		case "deflate":
			buffered := &peekReader{source: reader}
			if z, err := zlib.NewReader(buffered); err == nil {
				reader = z
			} else {
				reader = flate.NewReader(buffered.replay())
			}
		}
	}
	return reader, nil
}

type peekReader struct {
	source io.Reader
	seen   bytes.Buffer
}

func (p *peekReader) Read(b []byte) (int, error) {
	n, err := p.source.Read(b)
	p.seen.Write(b[:n])
	return n, err
}

func (p *peekReader) replay() io.Reader {
	return io.MultiReader(bytes.NewReader(p.seen.Bytes()), p.source)
}

func (d *DeliveryWorker) acknowledged(response *http.Response, text string) (bool, error) {
	if !jsonType.MatchString(strings.Join(response.Header.Values("Content-Type"), ", ")) {
		return false, nil
	}
	if length := strings.Join(response.Header.Values("Content-Length"), ", "); length != "" {
		if !digitsOnly.MatchString(length) || api.Number(length) > ntfyMaximumBytes {
			return false, nil
		}
	}
	reader, err := decodedBody(response)
	if err != nil {
		return false, nil
	}
	raw, err := io.ReadAll(io.LimitReader(reader, ntfyMaximumBytes+1))
	if err != nil || len(raw) > ntfyMaximumBytes || !utf8.Valid(raw) {
		return false, nil
	}
	value, err := jsjson.Parse(strings.TrimPrefix(string(raw), "\uFEFF"))
	message, ok := value.(*jsjson.Object)
	if err != nil || !ok {
		return false, nil
	}
	field := func(name string) any { v, _ := message.Get(name); return v }
	id, idOK := field("id").(string)
	at, timeOK := field("time").(float64)
	publication := field("event") == any("message") && idOK && ntfyMessageID.MatchString(id) && timeOK && at == math.Trunc(at) && math.Abs(at) <= 1<<53-1 && at >= 0
	topic, topicOK := field("topic").(string)
	if publication && topicOK && topic != d.config.Topic {
		return false, errTopic
	}
	confirmed := publication && topicOK && topic == d.config.Topic && field("message") == any(text)
	if d.config.Link != nil {
		confirmed = confirmed && field("click") == any(*d.config.Link)
	}
	return confirmed, nil
}
