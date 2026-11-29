package routes

import (
	"bytes"
	"database/sql"
	"errors"
	"io"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

var jellyfinPreferencePath = regexp.MustCompile(`^displaypreferences/[^/]+$`)

func (c *jellyfinCall) hasDeviceWrite() bool {
	return c.path == "sessions/capabilities" || c.path == "sessions/capabilities/full" || jellyfinPreferencePath.MatchString(c.path)
}

func (c *jellyfinCall) preferenceClient(fallback string) string {
	if value, found := c.query.values["client"]; found {
		return value
	}
	return fallback
}

func (c *jellyfinCall) readPreferences(identity jellyfinIdentity) (jellyfinResponse, error) {
	s, id := identity.scope, c.parts[1]
	client := c.preferenceClient(identity.device.client)
	exists, err := jellyfinTableExists(s, "jellyfin_compat_display_preferences")
	if err != nil {
		return jellyfinResponse{}, err
	}
	if !exists {
		return jellyfinResponse{}, api.ErrUnproven
	}
	var stored string
	err = s.QueryRow(`SELECT value FROM jellyfin_compat_display_preferences
		WHERE profile_id=? AND preference_id=? AND client=?`, s.Profile.ID, jellyfinClip(id, 100), jellyfinClip(client, 100)).Scan(&stored)
	if errors.Is(err, sql.ErrNoRows) {
		return jellyfinJSON(jellyfinRow{
			"Id": id, "SortBy": "SortName", "RememberIndexing": false, "PrimaryImageHeight": 250,
			"PrimaryImageWidth": 250, "CustomPrefs": jellyfinRow{}, "ScrollDirection": "Horizontal",
			"ShowBackdrop": true, "RememberSorting": false, "SortOrder": "Ascending", "ShowSidebar": false, "Client": client,
		}), nil
	}
	if err != nil {
		return jellyfinResponse{}, err
	}
	value, err := jsjson.Parse(stored)
	response := jellyfinJSON(value)
	if value == nil {
		response.raw = []byte("null")
	}
	return response, err
}

func (c *jellyfinCall) writeDevice() (jellyfinResponse, error) {
	r := c.request
	token := c.token()
	prefs := jellyfinPreferencePath.MatchString(c.path)
	c.aliases = newJellyfinAliases(c.config)
	var identity jellyfinIdentity
	var needsSchema bool
	err := r.ReadOpen(func(s *api.Session) error {
		current, err := jellyfinAuthenticate(s, token)
		if err != nil {
			return err
		}
		identity = current
		if err := c.requireRequestUser(identity.scope); err != nil {
			return err
		}
		if prefs {
			exists, err := jellyfinTableExists(identity.scope, "jellyfin_compat_display_preferences")
			needsSchema = !exists
			return err
		}
		return nil
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	body := jsjson.NewObject()
	var raw []byte
	if prefs || strings.HasSuffix(c.path, "/full") {
		body, raw, err = jellyfinReadBody(r)
		if err != nil {
			return jellyfinResponse{}, err
		}
	}
	if needsSchema {
		if _, err := c.encodePreferences(identity, body); err != nil {
			return jellyfinResponse{}, err
		}
		r.HTTP.Body = io.NopCloser(bytes.NewReader(raw))
		return jellyfinResponse{}, api.ErrUnproven
	}
	var encoded []byte
	if !prefs {
		encoded, err = c.capabilities(body)
		if err != nil {
			return jellyfinResponse{}, err
		}
	}
	err = r.WriteOpen(func(s *api.Session) error {
		current, err := jellyfinAuthenticate(s, token)
		if err != nil {
			return err
		}
		if current.scope.Profile.ID != identity.scope.Profile.ID {
			return api.Fail(401, jellyfinInvalidSession)
		}
		c.aliases = newJellyfinAliases(c.config)
		if err := c.requireRequestUser(current.scope); err != nil {
			return err
		}
		if !prefs {
			_, err := s.Exec("UPDATE jellyfin_compat_devices SET capabilities=? WHERE device_token=?", string(encoded), current.scope.Device)
			if err != nil {
				return err
			}
		} else if err := c.savePreferences(s, current, body); err != nil {
			return err
		}
		if err := renewJellyfinKey(s, current); err != nil {
			return err
		}
		if err := touchJellyfinActivity(s, current); err != nil {
			return err
		}
		return c.aliases.insertPending(s)
	})
	if errors.Is(err, api.ErrUnproven) {
		return jellyfinResponse{}, api.Busy()
	}
	return jellyfinEmpty(), err
}

func (c *jellyfinCall) capabilities(body *jsjson.Object) ([]byte, error) {
	playable := []string{}
	if values, ok := jellyfinField(body, "playablemediatypes").([]any); ok {
		for _, value := range values {
			if name, ok := value.(string); ok {
				playable = append(playable, name)
			}
			if len(playable) == 20 {
				break
			}
		}
	} else {
		types := c.query.list("playableMediaTypes")
		playable = append(playable, types[:min(20, len(types))]...)
	}
	profile, err := jellyfinDeviceProfile(jellyfinField(body, "deviceprofile"))
	if err != nil {
		return nil, err
	}
	return jsjson.Marshal(struct {
		PlayableMediaTypes []string       `json:"PlayableMediaTypes"`
		DeviceProfile      *jsjson.Object `json:"DeviceProfile"`
	}{playable, profile})
}

func jellyfinDeviceProfile(value any) (*jsjson.Object, error) {
	if value == nil {
		return nil, nil
	}
	input, ok := value.(*jsjson.Object)
	if !ok {
		return nil, api.Fail(400, "DeviceProfile must be an object.")
	}
	profile := jsjson.NewObject()
	for _, name := range []string{"DirectPlayProfiles", "TranscodingProfiles"} {
		value, _ := input.Get(name)
		if value == nil {
			continue
		}
		entries, ok := value.([]any)
		if !ok || len(entries) > 200 {
			return nil, api.Fail(400, "DeviceProfile."+name+" must be a list.")
		}
		values := make([]*jsjson.Object, 0, len(entries))
		for _, entry := range entries {
			fields, ok := entry.(*jsjson.Object)
			if !ok {
				return nil, api.Fail(400, "DeviceProfile."+name+" entries must be objects.")
			}
			object := jsjson.NewObject()
			for _, field := range []string{"Container", "VideoCodec", "AudioCodec", "Type", "Protocol"} {
				value, _ := fields.Get(field)
				if value == nil {
					continue
				}
				text, ok := value.(string)
				if !ok || jsstring.Length(text) > 500 {
					return nil, api.Fail(400, "DeviceProfile."+name+"."+field+" must be text.")
				}
				object.Set(field, text)
			}
			values = append(values, object)
		}
		profile.Set(name, values)
	}
	return profile, nil
}

func (c *jellyfinCall) encodePreferences(identity jellyfinIdentity, body *jsjson.Object) ([]byte, error) {
	body.Set("Id", c.parts[1])
	body.Set("Client", c.preferenceClient(identity.device.client))
	encoded, err := jsjson.Marshal(body)
	if err != nil {
		return nil, err
	}
	if jsstring.Length(string(encoded)) > 65536 {
		return nil, api.Fail(413, api.MessageTooLarge)
	}
	return encoded, nil
}

func (c *jellyfinCall) savePreferences(s *api.Session, identity jellyfinIdentity, body *jsjson.Object) error {
	encoded, err := c.encodePreferences(identity, body)
	if err != nil {
		return err
	}
	id, client := c.parts[1], c.preferenceClient(identity.device.client)
	_, err = s.Exec(`INSERT INTO jellyfin_compat_display_preferences (profile_id,preference_id,client,value,updated_at)
		VALUES (?,?,?,?,?) ON CONFLICT(profile_id,preference_id,client) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
		identity.scope.Profile.ID, jellyfinClip(id, 100), jellyfinClip(client, 100), string(encoded), s.Now())
	return err
}
