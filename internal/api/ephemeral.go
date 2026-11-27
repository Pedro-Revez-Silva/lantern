package api

type EphemeralWrite struct {
	Name   string
	Tables []string
}

var EphemeralWrites = []EphemeralWrite{
	{Name: "VOD playback metrics", Tables: []string{"playback_metrics"}},
	{Name: "media claim acquire, renew and release", Tables: []string{"media_claims", "media_claim_resources"}},
	{Name: "recording playback progress", Tables: []string{"dvr_progress"}},
	{Name: "household grant activity touch", Tables: []string{"account_sessions"}},
}

func (r *Request) WriteEphemeral(work func(*Writing) error) error {
	return r.write(r.kernel.store.WriteEphemeral, work)
}
