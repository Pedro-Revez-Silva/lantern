package routes

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

type demoTitle struct {
	id, name, kind, overview, genres, artwork string
	year, age, duration                       int
}

var demoTitles = []demoTitle{
	{"sintel", "Sintel", "movie", "A young woman follows the trail of an injured dragon across a world of ancient cities and frozen mountains. A beautifully crafted open film from the Blender Foundation.", `["Fantasy","Adventure"]`, "sintel", 2010, 12, 888},
	{"big-buck-bunny", "Big Buck Bunny", "movie", "A gentle giant’s perfect afternoon takes an unexpected turn when three woodland troublemakers decide to test his patience.", `["Animation","Comedy"]`, "big-buck-bunny", 2008, 6, 596},
	{"spring", "Spring", "movie", "A shepherd girl and her spirited dog journey into the mountains to awaken the ancient spirits that keep the seasons turning.", `["Animation","Fantasy"]`, "spring", 2019, 6, 476},
	{"cosmos-laundromat", "Cosmos Laundromat", "movie", "On a lonely island, a mysterious visitor offers a weary sheep the chance to experience a very different life.", `["Fantasy","Comedy"]`, "cosmos-laundromat", 2015, 12, 730},
	{"caminandes", "Caminandes: Llamigos", "movie", "A determined llama and a cheeky penguin discover that the best way to get what you want might be to work together.", `["Animation","Comedy"]`, "caminandes-llamigos", 2016, 6, 152},
	{"film-club", "Blender Film Club", "series", "A Lantern demo anthology of official Blender open-film trailers. Each episode has independent progress, with automatic next-episode playback.", `["Animation","Adventure"]`, "spring", 2026, 12, 180},
}

var retiredDemoArtwork = []any{
	"/art/agent-327.jpg",
	"/art/tears-of-steel.jpg",
	"/art/charge.jpg",
	"/art/wing-it.jpg",
}

func ClearRetiredDemoArtwork(ctx context.Context, kernel *api.Kernel) error {
	hasRetiredArtwork := false
	if err := kernel.BackgroundRead(ctx, func(b *api.Background) error {
		return b.QueryRow(`SELECT EXISTS(
			SELECT 1 FROM titles WHERE sample=1 AND (
				poster IN (?,?,?,?) OR backdrop IN (?,?,?,?)
			)
		)`, append(append([]any{}, retiredDemoArtwork...), retiredDemoArtwork...)...).Scan(&hasRetiredArtwork)
	}); err != nil {
		return err
	}
	if !hasRetiredArtwork {
		return nil
	}
	return kernel.BackgroundWrite(ctx, func(w *api.Background) error {
		if _, err := w.Exec("UPDATE titles SET poster='' WHERE sample=1 AND poster IN (?,?,?,?)", retiredDemoArtwork...); err != nil {
			return err
		}
		_, err := w.Exec("UPDATE titles SET backdrop='' WHERE sample=1 AND backdrop IN (?,?,?,?)", retiredDemoArtwork...)
		return err
	})
}

func SeedDemo(ctx context.Context, kernel *api.Kernel) error {
	found := false
	if err := kernel.BackgroundRead(ctx, func(b *api.Background) error {
		return b.QueryRow("SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?)", api.DemoHousehold).Scan(&found)
	}); err != nil {
		return err
	}
	if !found {
		password, err := kernel.HashSecret(ctx, "lantern-demo")
		if err != nil {
			return err
		}
		if err := kernel.BackgroundWrite(ctx, func(w *api.Background) error {
			return seedDemoHousehold(w, password)
		}); err != nil {
			return err
		}
	} else if err := ClearRetiredDemoArtwork(ctx, kernel); err != nil {
		return err
	}
	return registerDemoFiles(ctx, kernel)
}

func seedDemoHousehold(w *api.Background, password string) error {
	var alreadySeeded string
	err := w.QueryRow("SELECT id FROM accounts WHERE id=?", api.DemoHousehold).Scan(&alreadySeeded)
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if _, err := w.Exec("INSERT OR IGNORE INTO accounts (id,username,name,password,is_admin) VALUES (?,?,?,?,1)",
		api.DemoHousehold, "demo", "Demo household", password); err != nil {
		return err
	}
	if _, err := w.Exec(`INSERT OR IGNORE INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES
		('pedro',?,'Alex','amber',NULL,1),('sofia',?,'Maya','sage',NULL,0),('kids',?,'Kids','blue',8,0)`,
		api.DemoHousehold, api.DemoHousehold, api.DemoHousehold); err != nil {
		return err
	}
	for _, title := range demoTitles {
		artwork := "/art/" + title.artwork + ".jpg"
		if _, err := w.Exec(`INSERT OR IGNORE INTO titles
			(id,name,kind,year,overview,genres,age_rating,duration,poster,backdrop,sample) VALUES (?,?,?,?,?,?,?,?,?,?,1)`,
			title.id, title.name, title.kind, title.year, title.overview, title.genres, title.age, title.duration, artwork, artwork); err != nil {
			return err
		}
	}
	if _, err := w.Exec(`INSERT OR IGNORE INTO episodes VALUES
		('film-club-1','film-club',1,1,'Sintel · official trailer'),
		('film-club-2','film-club',1,2,'Big Buck Bunny · official trailer')`); err != nil {
		return err
	}
	for _, interest := range [][2]string{
		{"pedro", "sintel"}, {"pedro", "film-club"},
		{"sofia", "spring"}, {"sofia", "big-buck-bunny"}, {"kids", "big-buck-bunny"},
	} {
		if _, err := w.Exec("INSERT OR IGNORE INTO interests (id,profile_id,title_id) VALUES (?,?,?)", newID(), interest[0], interest[1]); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT OR IGNORE INTO acquisitions (id,title_id) VALUES (?,?)", newID(), interest[1]); err != nil {
			return err
		}
	}
	if _, err := w.Exec("INSERT OR IGNORE INTO watchlist VALUES ('pedro','spring')"); err != nil {
		return err
	}
	if _, err := w.Exec(`INSERT OR IGNORE INTO progress (profile_id,item_id,title_id,position,duration)
		VALUES ('pedro','sintel','sintel',14,52)`); err != nil {
		return err
	}
	_, err = w.Exec(`INSERT OR IGNORE INTO request_events (id,title_id,profile_id,kind,occurred_at)
		SELECT 'initial-' || i.id,i.title_id,i.profile_id,'requested',i.requested_at FROM interests i
		WHERE NOT EXISTS (SELECT 1 FROM request_events e WHERE e.title_id=i.title_id AND e.profile_id=i.profile_id AND e.kind='requested')`)
	return err
}

type demoFile struct {
	id, title, path string
	episode         any
	duration        any
	resolution      any
	captions        []demoCaption
}

type demoCaption struct {
	path, language, label string
}

func registerDemoFiles(ctx context.Context, kernel *api.Kernel) error {
	files, manifestErr := discoverDemoFiles()
	if len(files) == 0 {
		return manifestErr
	}
	if err := kernel.BackgroundWrite(ctx, func(w *api.Background) error {
		for _, file := range files {
			if _, err := w.Exec(`INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,source)
				VALUES (?,?,?,?,'video/mp4',?,?,'demo') ON CONFLICT(id) DO UPDATE SET path=excluded.path,present=1`,
				file.id, file.title, file.episode, file.path, file.duration, file.resolution); err != nil {
				return err
			}
			for _, caption := range file.captions {
				if _, err := w.Exec(`INSERT OR IGNORE INTO subtitles (id,file_id,path,language,label) VALUES (?,?,?,?,?)`,
					file.id+"-"+caption.language, file.id, caption.path, caption.language, caption.label); err != nil {
					return err
				}
			}
		}
		return nil
	}); err != nil {
		return err
	}
	return manifestErr
}

func discoverDemoFiles() ([]demoFile, error) {
	root, err := filepath.Abs(media.DemoRoot)
	if err != nil {
		return nil, err
	}
	var manifest *jsjson.Object
	nullManifest := false
	if content, err := os.ReadFile(filepath.Join(root, "manifest.json")); err == nil {
		value, err := jsjson.Parse(jsstring.Decode(content))
		nullManifest = err == nil && value == nil
		manifest, _ = value.(*jsjson.Object)
	}
	var files []demoFile
	for _, entry := range []struct{ title, name, episode string }{
		{"sintel", "sintel", ""},
		{"big-buck-bunny", "big-buck-bunny", ""},
		{"film-club", "sintel", "film-club-1"},
		{"film-club", "big-buck-bunny", "film-club-2"},
	} {
		listed := filepath.Join(root, entry.name+".mp4")
		if _, err := os.Stat(listed); err != nil {
			continue
		}
		path, err := filepath.EvalSymlinks(listed)
		if err != nil {
			return nil, err
		}
		file := demoFile{id: "demo-" + entry.title, title: entry.title, path: path, duration: float64(0)}
		if entry.episode != "" {
			file.id, file.episode = "demo-"+entry.episode, entry.episode
		}
		if nullManifest {
			return nil, fmt.Errorf("Cannot read properties of null (reading '%s')", entry.name)
		}
		if manifest != nil {
			value, _ := manifest.Get(entry.name)
			if fields, ok := value.(*jsjson.Object); ok {
				if duration, _ := fields.Get("duration"); duration != nil {
					file.duration = duration
				}
				file.resolution, _ = fields.Get("resolution")
				if err := validateDemoBinding(file.duration, 6); err != nil {
					return files, err
				}
				if err := validateDemoBinding(file.resolution, 7); err != nil {
					return files, err
				}
			}
		}
		for _, caption := range []demoCaption{
			{language: "en", label: "English · sample captions"},
			{language: "pt-PT", label: "Português (Portugal) · legendas de demonstração"},
		} {
			caption.path = listed + "." + caption.language + ".vtt"
			if _, err := os.Stat(caption.path); err == nil {
				file.captions = append(file.captions, caption)
			}
		}
		files = append(files, file)
	}
	return files, nil
}

func validateDemoBinding(value any, parameter int) error {
	switch value.(type) {
	case nil, bool, float64, string:
		return nil
	default:
		return fmt.Errorf("Provided value cannot be bound to SQLite parameter %d.", parameter)
	}
}
