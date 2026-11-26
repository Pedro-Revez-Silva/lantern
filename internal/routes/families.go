package routes

import "lantern/internal/api"

type familyMode int

const (
	nativeMember familyMode = iota
	countedMember
	singleSignOnMember
)

type familyMember struct {
	Node  string
	Route string
	Mode  familyMode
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

func (f *rateFamily) count(suffix func(*api.Request) string) *api.Count {
	return &api.Count{Key: func(r *api.Request) string { return f.Bucket + suffix(r) }, Limit: f.Limit}
}

var pairingFamily = rateFamily{Bucket: "tv-pairing", Limit: 10, Group: "tv-pairing", Members: []familyMember{
	{Node: "http.ts: if (path === 'tv-pairing' && method === 'POST') {", Route: "POST tv-pairing"},
}}

var approvalFamily = rateFamily{Bucket: "tv-approve:", Limit: 10, Group: "tv-pairing", Members: []familyMember{
	{Node: "http.ts: if (path === 'tv-pairing/approve' && method === 'POST') { / if (path.startsWith('tv-pairing/')) {", Route: "POST tv-pairing/approve"},
}}

var codeLookupFamily = rateFamily{Bucket: "tv-code:", Limit: 30, Group: "pairing-code", Members: []familyMember{
	{Node: "http.ts: if (method === 'GET') { / if (path.startsWith('tv-pairing/')) {", Route: "GET tv-pairing/...code"},
}}

var profileFamily = rateFamily{Bucket: "profile:", Limit: 10, Group: "profile-selection", Members: []familyMember{
	{Node: "http.ts: if (path === 'profiles/select' && method === 'POST') {", Route: "POST profiles/select"},
}}

var loginFamily = rateFamily{Bucket: "login:", Limit: 10, Group: "sign-in", Members: []familyMember{
	{Node: "http.ts: } else if (path === 'auth/login') { / if (path.startsWith('auth/') && method === 'POST') {", Route: "POST auth/login"},
}}

var registrationFamily = rateFamily{Bucket: "registration", Limit: 10, Group: "sign-in", Members: []familyMember{
	{Node: "http.ts: } else if (path === 'auth/register') { / if (path.startsWith('auth/') && method === 'POST') {", Route: "POST auth/register"},
}}

var rateFamilies = []*rateFamily{&pairingFamily, &approvalFamily, &codeLookupFamily, &profileFamily, &loginFamily, &registrationFamily}
