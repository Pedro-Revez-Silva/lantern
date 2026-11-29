package routes

import (
	"net/http"
	"testing"
)

func TestLegacyProgressUsesSharedProgressAndRefusesManagedItems(t *testing.T) {
	f := newFixture(t)
	seedTVGuide(t, f,
		"INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',10),('adult','Adult','movie',18),('show','Show','series',8)",
		"INSERT INTO episodes (id,title_id,season,number,name) VALUES ('part','show',1,1,'Part'),('range','show',1,2,'Range')",
		"INSERT INTO files (id,title_id,path,mime,duration) VALUES ('film-file','film','/film','video/mp4',100),('combined','show','/combined','video/mp4',100)",
		"INSERT INTO episode_part_sets VALUES ('join','show','part',2,'{}','digest','{}','{}',1,'owner','home','review','digest',1)",
		"INSERT INTO combined_episode_sets VALUES ('set','combined','show','media','digest','/combined','1','2','3','4','{}','digest',1,'owner','home','preview',NULL,'{}',1)",
		"INSERT INTO episode_file_segments VALUES ('segment','set',1,'show','range',0,1,0,1,'{}')",
	)
	send := func(title, item string) (int, string) {
		return f.send(http.MethodPost, "/api/progress/"+title, memberToken, `{"itemId":"`+item+`","position":30,"duration":20,"completed":false,"sessionKey":"member-legacy-session"}`)
	}
	status, body := send("film", "film")
	expect(t, status, body, 200, `{"ok":true}`)
	status, body = send("adult", "adult")
	expect(t, status, body, 404, `{"error":"This title is not available for this profile."}`)
	status, body = send("show", "part")
	expect(t, status, body, 409, `{"error":"This episode is joined from separate files. Update Lantern on this device to save its progress."}`)
	status, body = send("show", "range")
	expect(t, status, body, 409, `{"error":"This episode plays from a reviewed range of a combined file. Update Lantern on this device to save its progress."}`)
	seedTVGuide(t, f, "INSERT INTO media_default_promotions VALUES ('promotion','film',NULL,'film',NULL,NULL,'film-file','attempt','policy',1,0,NULL,'owner',1)")
	status, body = send("film", "film")
	expect(t, status, body, 409, `{"error":"This item’s default version changed after a reviewed upgrade, so this app cannot say which version it played. Update Lantern on this device to save progress; your saved places on each version are unchanged."}`)
	var progress, viewing, versions int
	if err := f.raw.QueryRow("SELECT (SELECT COUNT(*) FROM progress WHERE profile_id='member' AND position=20 AND activity_order=1), (SELECT COUNT(*) FROM viewing_sessions WHERE profile_id='member' AND position=20), (SELECT COUNT(*) FROM media_version_progress)").Scan(&progress, &viewing, &versions); err != nil {
		t.Fatal(err)
	}
	if progress != 1 || viewing != 1 || versions != 0 {
		t.Fatalf("progress %d, viewing %d, versions %d", progress, viewing, versions)
	}
}
