package routes

import (
	"database/sql"
	"errors"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

type jellyfinCast struct {
	name, role, person, photo string
}

type jellyfinFacts struct {
	server, tagline string
	cast, crew      []jellyfinCast
	studios         []string
}

func loadJellyfinFacts(s *api.Scope, title string) (*jellyfinFacts, error) {
	exists, err := jellyfinTableExists(s, "jellyfin_migrations")
	if err != nil || !exists {
		return nil, err
	}
	var raw, server, genres string
	err = s.QueryRow(`SELECT f.facts,f.server_id,t.genres FROM jellyfin_migration_title_facts f
		JOIN titles t ON t.id=f.title_id WHERE f.title_id=?`, title).Scan(&raw, &server, &genres)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if _, err := jsjson.Parse(api.JSString(jellyfinFalsyDefault(genres, "[]"))); err != nil {
		return nil, err
	}
	value, err := jsjson.Parse(raw)
	if err != nil {
		return nil, err
	}
	object, ok := value.(*jsjson.Object)
	if !ok {
		return nil, api.ErrUnproven
	}
	for _, name := range []string{"premiere", "endDate"} {
		if value, _ := object.Get(name); truthy(value) {
			if _, ok := value.(string); !ok {
				return nil, api.ErrUnproven
			}
		}
	}
	facts := &jellyfinFacts{server: server}
	tagline, _ := object.Get("tagline")
	if tagline != nil {
		if facts.tagline, ok = tagline.(string); !ok {
			return nil, api.ErrUnproven
		}
	}
	rawStudios, _ := object.Get("studios")
	studios, ok := rawStudios.([]any)
	if !ok {
		return nil, api.ErrUnproven
	}
	for _, value := range studios {
		name, ok := value.(string)
		if !ok {
			return nil, api.ErrUnproven
		}
		facts.studios = append(facts.studios, name)
	}
	facts.cast, err = jellyfinPeople(object, "cast", 20)
	if err != nil {
		return nil, err
	}
	facts.crew, err = jellyfinPeople(object, "crew", 8)
	return facts, err
}

func jellyfinPeople(facts *jsjson.Object, key string, limit int) ([]jellyfinCast, error) {
	value, _ := facts.Get(key)
	entries, ok := value.([]any)
	if !ok {
		return nil, api.ErrUnproven
	}
	out := make([]jellyfinCast, 0, min(limit, len(entries)))
	for _, value := range entries[:min(limit, len(entries))] {
		object, ok := value.(*jsjson.Object)
		if !ok {
			return nil, api.ErrUnproven
		}
		var item jellyfinCast
		for field, target := range map[string]*string{"name": &item.name, "role": &item.role, "person": &item.person, "photo": &item.photo} {
			value, exists := object.Get(field)
			if value == nil && (field == "person" || field == "photo") {
				continue
			}
			if text, ok := value.(string); ok && exists {
				*target = text
			} else {
				return nil, api.ErrUnproven
			}
		}
		out = append(out, item)
	}
	return out, nil
}

func (p jellyfinCast) currentPhoto(s *api.Scope, server string) (string, error) {
	if !jellyfinGUID.MatchString(p.person) || p.photo == "" {
		return "", nil
	}
	var tag, sha string
	err := s.QueryRow("SELECT sha256,tag FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=?", server, p.person).Scan(&sha, &tag)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil || tag != p.photo {
		return "", err
	}
	if !jellyfinGUID.MatchString(jellyfinClip(sha, 32)) {
		return "", nil
	}
	return sha, nil
}

func (c *jellyfinCall) addCredits(s *api.Scope, item jellyfinRow, title string) error {
	facts, err := loadJellyfinFacts(s, title)
	if err != nil || facts == nil {
		return err
	}
	people := []any{}
	for index, person := range facts.cast {
		sha, err := person.currentPhoto(s, facts.server)
		if err != nil {
			return err
		}
		key := "cast:" + strconv.Itoa(index)
		if sha != "" {
			key = "person:" + person.person
		}
		item, err := c.credit(s, title, key, person.name, person.role, "Actor", sha)
		if err != nil {
			return err
		}
		people = append(people, item)
	}
	for index, person := range facts.crew {
		item, err := c.credit(s, title, "crew:"+strconv.Itoa(index), person.name, "", person.role, "")
		if err != nil {
			return err
		}
		people = append(people, item)
	}
	studios := []any{}
	for _, name := range facts.studios {
		id, err := c.aliases.id(s, "studio", name)
		if err != nil {
			return err
		}
		studios = append(studios, jellyfinRow{"Name": name, "Id": id})
	}
	taglines := []string{}
	if facts.tagline != "" {
		taglines = append(taglines, facts.tagline)
	}
	item["People"], item["Studios"], item["Taglines"] = people, studios, taglines
	return nil
}

func (c *jellyfinCall) credit(s *api.Scope, title, key, name, role, kind, photo string) (jellyfinRow, error) {
	encoded, err := jsjson.Marshal([]string{title, key})
	if err != nil {
		return nil, err
	}
	id, err := c.aliases.id(s, "person", string(encoded))
	if err != nil {
		return nil, err
	}
	item := jellyfinRow{"Name": name, "Id": id, "Role": role, "Type": kind}
	if photo != "" {
		tag, err := c.imageTag(s, id, "person", jellyfinClip(photo, 32))
		if err != nil {
			return nil, err
		}
		item["PrimaryImageTag"] = tag
	}
	return item, nil
}

func jellyfinPersonArtwork(s *api.Scope, native string) (jellyfinArtwork, error) {
	parsed, err := jsjson.Parse(native)
	fields, ok := parsed.([]any)
	if err != nil || !ok || len(fields) != 2 {
		return jellyfinArtwork{}, api.Fail(404, jellyfinImageNotFound)
	}
	title, titleOK := fields[0].(string)
	key, keyOK := fields[1].(string)
	id, person := strings.CutPrefix(key, "person:")
	if !titleOK || !keyOK || !person || !jellyfinGUID.MatchString(id) {
		return jellyfinArtwork{}, api.Fail(404, jellyfinImageNotFound)
	}
	if _, err := s.TitleRow(title); err != nil {
		return jellyfinArtwork{}, err
	}
	facts, err := loadJellyfinFacts(s, title)
	if err != nil {
		return jellyfinArtwork{}, err
	}
	if facts != nil {
		for _, cast := range facts.cast {
			if cast.person != id {
				continue
			}
			sha, err := cast.currentPhoto(s, facts.server)
			if err != nil {
				return jellyfinArtwork{}, err
			}
			if sha != "" {
				if !jellyfinRawArtID.MatchString(title) {
					return jellyfinArtwork{}, api.ErrUnproven
				}
				return jellyfinArtworkRow(s.QueryRow("SELECT mime,sha256,size,bytes FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=?", facts.server, id))
			}
			break
		}
	}
	return jellyfinArtwork{}, api.Fail(404, jellyfinImageNotFound)
}

type jellyfinEpisodeFact struct {
	name, overview any
	sha            string
}

type jellyfinEpisodeSeason struct {
	title  string
	season float64
}

func (c *jellyfinCall) episodeFact(s *api.Scope, title string, season float64, episode string) (jellyfinEpisodeFact, error) {
	key := jellyfinEpisodeSeason{title, season}
	if c.episodeFacts == nil {
		c.episodeFacts = map[jellyfinEpisodeSeason]map[string]jellyfinEpisodeFact{}
	}
	if data, loaded := c.episodeFacts[key]; loaded {
		return data[episode], nil
	}
	var missing jellyfinEpisodeFact
	exists, err := jellyfinTableExists(s, "jellyfin_migrations")
	if err != nil || !exists {
		return missing, err
	}
	rows, err := scanAll(s, `SELECT e.id,e.name,f.facts,a.sha256 FROM episodes e
		LEFT JOIN jellyfin_migration_episode_facts f ON f.episode_id=e.id
		LEFT JOIN jellyfin_migration_episode_art a ON a.episode_id=e.id
		WHERE e.title_id=? AND e.season=? AND (f.episode_id IS NOT NULL OR a.episode_id IS NOT NULL)
		ORDER BY e.number`, title, season)
	if err != nil {
		return missing, err
	}
	values := map[string]jellyfinEpisodeFact{}
	for _, row := range rows {
		id, sha := rowText(row, "id"), jellyfinClip(rowText(row, "sha256"), 32)
		fact := jellyfinEpisodeFact{name: row["name"].JS()}
		if jellyfinGUID.MatchString(sha) {
			fact.sha = sha
		}
		if raw := row["facts"]; raw.Truthy() {
			value, err := api.ParseColumn(raw.JS())
			if err != nil {
				return missing, err
			}
			if value == nil {
				return missing, api.Fail(500, api.MessageInternal)
			}
			if object, ok := value.(*jsjson.Object); ok {
				if name, _ := object.Get("name"); truthy(name) {
					fact.name = name
				}
				fact.overview, _ = object.Get("overview")
			}
		}
		values[id] = fact
	}
	c.episodeFacts[key] = values
	return values[episode], nil
}
