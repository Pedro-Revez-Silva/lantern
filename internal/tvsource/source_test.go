package tvsource

import (
	"bytes"
	"compress/gzip"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

func TestReadSourceFollowsOnlyAllowedRedirectsAndInflatesWithinLimit(t *testing.T) {
	var contacted atomic.Bool
	disallowed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		contacted.Store(true)
	}))
	defer disallowed.Close()
	var packed bytes.Buffer
	compressed := gzip.NewWriter(&packed)
	compressed.Write([]byte("#EXTM3U\n#EXTINF:-1 tvg-id='provider,one' group-title='Ignore',Name\n#EXTGRP: Group\nstream.ts\n#EXTINF:-1,Skip\nudp://127.0.0.1:12345\n"))
	compressed.Write([]byte(strings.Repeat(" ", 300)))
	compressed.Close()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/playlist":
			http.Redirect(w, r, "/sub/list.gz", 302)
		case "/foreign":
			http.Redirect(w, r, disallowed.URL, 302)
		case "/sub/list.gz":
			w.Write(packed.Bytes())
		default:
			t.Errorf("unexpected provider request to %s", r.URL.Path)
		}
	}))
	defer provider.Close()

	source := NewSource(provider.URL)
	text, base, err := source.Read(t.Context(), provider.URL+"/playlist", 1000)
	if err != nil {
		t.Fatal(err)
	}
	list, err := ParsePlaylist(text, base)
	if err != nil || len(list) != 1 {
		t.Fatal(list, err)
	}
	channel := list[0]
	if channel.URL.String() != provider.URL+"/sub/stream.ts" || !source.Allowed(channel.URL) ||
		channel.Group != "Group" || channel.GuideID != "provider,one" || channel.Name != "Name" || channel.Number != 1 {
		t.Fatal(channel)
	}
	if _, _, err := source.Read(t.Context(), provider.URL+"/sub/list.gz", packed.Len()); err == nil {
		t.Fatal("inflated bytes fit a compressed-size limit")
	}
	if _, _, err := source.Read(t.Context(), provider.URL+"/foreign", 1000); err == nil || contacted.Load() {
		t.Fatal("disallowed redirect was followed", err)
	}
}

func TestXMLTVPreservesEvidenceAndInfersOnlyUndeclaredEnds(t *testing.T) {
	guide, err := ParseGuide(`<?xml version="1.0"?>
	<!DOCTYPE tv SYSTEM "xmltv.dtd">
	<tv>
		<channel id="guide&amp;one" xmlns="urn:guide"><display-name>Guide &amp;amp; One</display-name></channel>
		<programme channel="guide&amp;one" start="20261129120000 CET"><title>One <!-- ignored --> <![CDATA[ &amp; two ]]></title>
			<episode-num system="xmltv_ns">0.2/6.0/1</episode-num>
			<episode-num system="imdb.com">title/tt1234567</episode-num>
			<episode-num>Ｓ１Ｅ３</episode-num><new/><premiere/><rating system="age"><value>6+</value></rating>
		</programme>
		<programme channel="guide&amp;one" start="20261129120000 UTC" stop="20261129130000 UTC"><title>Two</title>
			<episode-num system="xmltv_ns">0.2.0</episode-num><episode-num system="xmltv_ns">broken</episode-num>
			<new malformed="1"/><previously-shown>broken</previously-shown>
		</programme>
	</tv>`)
	if err != nil || len(guide.Programmes) != 2 {
		t.Fatal(guide, err)
	}
	a, b := guide.Programmes[0], guide.Programmes[1]
	if guide.Channels[0] != (GuideChannel{"guide&one", "Guide &amp; One"}) ||
		a.Title != "One & two " || a.Start != "2026-11-29T11:00:00.000Z" || a.End == nil || *a.End != b.Start || a.DeclaredEnd != nil || b.DeclaredEnd == nil {
		t.Fatal(guide)
	}
	episode := a.Evidence
	if episode == nil || episode.Newness != "new" || !episode.Premiere || episode.Coordinates.Status != "listed" ||
		*episode.Coordinates.Episode != 3 || *episode.Coordinates.EpisodeTotal != 6 || *episode.OnScreen != "S1E3" ||
		!reflect.DeepEqual(episode.Identifiers, []Identifier{{"imdb.com", "title/tt1234567"}}) {
		t.Fatal(episode)
	}
	if b.Evidence.Newness != "conflicting" || b.Evidence.Coordinates.Status != "conflicting" ||
		strings.Join(b.Evidence.Notes, ",") != "malformed-new,malformed-previously-shown" {
		t.Fatal(b.Evidence)
	}
	for _, bad := range []string{`<tv><channel id="a"></tv>`, `<!DOCTYPE tv [<!ENTITY a "x">]><tv><tag/></tv>`, `<tv><channel id="a"/><channel id="a"/></tv>`,
		`<tv><channel id="a"><display-name>One & Two</display-name></channel></tv>`,
		`<tv><channel id="a"></channel></tv><other><x/></other>`,
	} {
		if _, err := ParseGuide(bad); err == nil {
			t.Fatal("accepted invalid guide", bad)
		}
	}
}

func TestHTTPSourceRefusesShortAndUnsolicitedBrotliDocuments(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "br") {
			t.Error("IPTV source request advertised Brotli")
		}
		if r.URL.Path == "/short" {
			w.Header().Set("Content-Length", "64")
		} else {
			w.Header().Set("Content-Encoding", "br")
		}
		w.Write([]byte("#EXTM3U\n"))
	}))
	defer provider.Close()
	source := NewSource(provider.URL)
	for _, path := range []string{"/short", "/brotli"} {
		if data, _, err := source.Read(t.Context(), provider.URL+path, 100); err == nil || data != "" {
			t.Fatalf("%s produced data %q and error %v", path, data, err)
		}
	}
}
