package routes

import "lantern/internal/api"

type familyMode int

const (
	nativeMember familyMode = iota
	countedMember
	singleSignOnMember
)

type familyMember struct {
	Node    string
	Routes  []string
	Counted []string
	Mode    familyMode
}

type rateFamily struct {
	Bucket  string
	Limit   int
	Group   string
	Members []familyMember
}

func (f *rateFamily) hit(r *api.Request, suffix string) error {
	return r.RateLimit(f.Bucket+suffix, f.Limit)
}

func (f *rateFamily) countDevice(before func(*api.Request) error) *api.Count {
	return &api.Count{Key: func(r *api.Request) string { return f.Bucket + r.Device }, Limit: f.Limit, Before: before}
}

func (f *rateFamily) countWhen(applies func(*api.Request) bool) *api.Count {
	return &api.Count{Key: func(r *api.Request) string { return f.Bucket + r.Device }, Limit: f.Limit, When: applies}
}

var pairingFamily = rateFamily{Bucket: "tv-pairing", Limit: 10, Group: "tv-pairing", Members: []familyMember{
	{Node: "http.ts: if (path === 'tv-pairing' && method === 'POST') {", Routes: []string{"POST tv-pairing"}},
}}

var approvalFamily = rateFamily{Bucket: "tv-approve:", Limit: 10, Group: "tv-pairing", Members: []familyMember{
	{Node: "http.ts: if (path === 'tv-pairing/approve' && method === 'POST') { / if (path.startsWith('tv-pairing/')) {", Routes: []string{"POST tv-pairing/approve"}},
}}

var codeLookupFamily = rateFamily{Bucket: "tv-code:", Limit: 30, Group: "pairing-code", Members: []familyMember{
	{Node: "http.ts: if (method === 'GET') { / if (path.startsWith('tv-pairing/')) {", Routes: []string{"GET tv-pairing/...code"}},
}}

var profileFamily = rateFamily{Bucket: "profile:", Limit: 10, Group: "profile-selection", Members: []familyMember{
	{Node: "http.ts: if (path === 'profiles/select' && method === 'POST') {", Routes: []string{"POST profiles/select"}},
}}

var loginFamily = rateFamily{Bucket: "login:", Limit: 10, Group: "sign-in", Members: []familyMember{
	{Node: "http.ts: } else if (path === 'auth/login') { / if (path.startsWith('auth/') && method === 'POST') {", Routes: []string{"POST auth/login"}},
}}

var registrationFamily = rateFamily{Bucket: "registration", Limit: 10, Group: "sign-in", Members: []familyMember{
	{Node: "http.ts: } else if (path === 'auth/register') { / if (path.startsWith('auth/') && method === 'POST') {", Routes: []string{"POST auth/register"}},
}}

var manageFamily = rateFamily{Bucket: "manage:", Limit: 10, Group: "household-management", Members: []familyMember{
	{Node: "http.ts: if (path === 'profiles/create' && method === 'POST') {", Routes: []string{"POST profiles/create"}},
	{Node: "http.ts: if (path === 'profiles/protect' && method === 'POST') {", Routes: []string{"POST profiles/protect"}},
	{Node: "http.ts: if (path === 'profiles/edit' && method === 'POST') {", Routes: []string{"POST profiles/edit"}},
	{Node: "http.ts: if (path === 'household/password' && method === 'POST') {", Routes: []string{"POST household/password"}},
	{Node: "http.ts: if (path === 'household/devices' && method === 'POST') {", Routes: []string{"POST household/devices"}},
	{Node: "http.ts: if (path === 'manage/accounts' && method === 'POST') {", Routes: []string{"POST manage/accounts"}},
	{Node: "http.ts: if (accountMatch && method === 'POST') {", Routes: []string{"POST manage/accounts/:account", "POST manage/accounts/:account/password"}},
	{Node: "http.ts: else if (path.includes('/labels/')) / if (method === 'POST') { / if (path.startsWith('media-versions/')) {", Routes: []string{"POST media-versions/*"}, Mode: countedMember},
	{Node: "identity-provider.ts: } else if (input.purpose === 'link') { / async function start(route: IdentityProviderRoute): Promise<Response> {", Mode: singleSignOnMember},
	{Node: "identity-provider.ts: async function setPassword(route: IdentityProviderRoute): Promise<Response> {", Mode: singleSignOnMember},
	{Node: "identity-provider.ts: async function unlinkOwn(route: IdentityProviderRoute): Promise<Response> {", Mode: singleSignOnMember},
	{Node: "identity-provider.ts: async function invite(route: IdentityProviderRoute): Promise<Response> {", Mode: singleSignOnMember},
	{Node: "identity-provider.ts: async function manageChange(route: IdentityProviderRoute, action: 'cancel' | 'unlink') {", Mode: singleSignOnMember},
}}

var setupGlobalFamily = rateFamily{Bucket: "account-setup", Limit: 60, Group: accountSetupGroup, Members: []familyMember{
	{Node: "account-setup.ts: ", Routes: []string{"* auth/setup"}},
}}

var setupTokenFamily = rateFamily{Bucket: "account-setup:", Limit: 5, Group: accountSetupGroup, Members: []familyMember{
	{Node: "account-setup.ts: ", Routes: []string{"* auth/setup"}},
}}

var setupManagementFamily = rateFamily{Bucket: "account-setup:manage:", Limit: 20, Group: accountSetupGroup, Members: []familyMember{
	{Node: "http.ts: if (path.startsWith('manage/account-setup/')) {", Routes: []string{"* manage/account-setup/...target"}},
}}
var operationalMetricsFamily = rateFamily{Bucket: "operational-metrics:", Limit: 30, Group: OperationalMetricsGroup, Members: []familyMember{
	{Node: "http.ts: if (path === 'manage/metrics' || path.startsWith('manage/metrics/')) {", Routes: []string{"* manage/metrics", "* manage/metrics/*"}},
}}
var acquisitionSearchFamily = rateFamily{Bucket: "acquisition-search:", Limit: 10, Group: AcquisitionGroup, Members: []familyMember{
	{Node: "http.ts: if (action === 'search' && method === 'POST') { / if (acquisitionMatch) {", Routes: []string{"POST acquisition/:title/search"}},
}}

var rateFamilies = []*rateFamily{&historyImportFamily, &seerrReadFamily, &seerrWriteFamily, &acquisitionSearchFamily, &pairingFamily, &approvalFamily, &codeLookupFamily, &profileFamily, &loginFamily, &registrationFamily, &manageFamily, &historyExportFamily, &viewerFamily, &playbackFamily, &capabilitiesFamily, &ownershipFamily, &encoderCheckFamily, &coordinateFamily, &programmeSearchFamily, &setupGlobalFamily, &setupTokenFamily, &setupManagementFamily, &operationalMetricsFamily, &overviewFamily, &jobEventExportFamily, &jobEventRetentionFamily}

var overviewFamily = rateFamily{Bucket: "overview:", Limit: 30, Group: OperatorStatusGroup, Members: []familyMember{
	{Node: "http.ts: if (path === 'manage/status' && method === 'GET') {", Routes: []string{"GET manage/status"}},
}}

var jobEventExportFamily = rateFamily{Bucket: "job-event-export:", Limit: 6, Group: JobEventExportGroup, Members: []familyMember{
	{Node: "http.ts: if (path === 'manage/job-event-export') {", Routes: []string{"* manage/job-event-export"}},
}}

var jobEventRetentionFamily = rateFamily{Bucket: "job-event-retention:", Limit: 20, Group: BackgroundWorkGroup, Members: []familyMember{
	{Node: "http.ts: if (method !== 'GET') / if (path === 'manage/job-event-retention' || path.startsWith('manage/job-event-retention/')) {", Routes: []string{"* manage/job-event-retention/*"}},
}}

var historyImportFamily = rateFamily{Bucket: "history-import:", Limit: 30, Group: HistoryImportGroup, Members: []familyMember{
	{Node: "http.ts: if (method !== 'GET') / if (path === 'history-import' || path.startsWith('history-import/')) {", Routes: []string{
		"* " + HistoryImportGroup, "* " + HistoryImportGroup + "/...rest",
	}},
}}

var seerrReadFamily = rateFamily{Bucket: "seerr-migration:read:", Limit: 240, Group: SeerrGroup, Members: []familyMember{
	{Node: "http.ts: if (method === 'GET') { / if (path === 'manage/seerr-migration' || path.startsWith('manage/seerr-migration/')) {", Routes: []string{
		"* " + seerrPath, "* " + seerrPath + "/...rest", "* " + seerrMigrationPath, "* " + seerrMigrationPath + "/...rest", "* " + seerrWatchPath, "* " + seerrWatchPath + "/...rest", "GET " + seerrPath + "/holds",
	}},
}}

var seerrWriteFamily = rateFamily{Bucket: "seerr-migration:write:", Limit: 600, Group: SeerrGroup, Members: []familyMember{
	{Node: "http.ts: if (path === 'manage/seerr-migration' || path.startsWith('manage/seerr-migration/')) {", Routes: []string{
		"* " + seerrPath, "* " + seerrPath + "/...rest", "* " + seerrMigrationPath, "* " + seerrMigrationPath + "/...rest", "* " + seerrWatchPath, "* " + seerrWatchPath + "/...rest", "POST " + seerrPath + "/holds/:interest/allow",
	}},
}}
