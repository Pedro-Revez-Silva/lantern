package routes

import (
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type arrBridge struct {
	state, message string
}

type arrFileSource struct {
	submission     media.Row
	episode, label string
	remoteFileID   any
}

var arrMIME = map[string]string{
	".mp4": "video/mp4", ".m4v": "video/mp4", ".mkv": "video/x-matroska",
	".webm": "video/webm", ".mov": "video/quicktime",
}

func arrLocalInside(root, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != "." && !strings.HasPrefix(relative, "..") && !filepath.IsAbs(relative)
}

func arrSameDirectory(path, device, inode string) bool {
	_, actualDevice, actualInode, err := arrStat(path)
	return err == nil && actualDevice == device && actualInode == inode
}

func (a *arrRoutes) reviewedRoot(submission media.Row, root any, tables arrTables) (media.Library, bool) {
	libraries, mappings := a.scopeFacts()
	library := arrLibrary(libraries, arrText(root, "libraryId"))
	kind := "movies"
	if tables.series {
		kind = "series"
	}
	if !arrUsableLibrary(library, kind) || !arrSameDirectory(library.Physical, arrText(root, "device"), arrText(root, "inode")) {
		return library, false
	}
	if mapping := arrValue(root, "mapping"); mapping != nil {
		current := mappings.current(scanText(submission, "target_id"), arrText(mapping, "arrRoot"))
		if current == nil || current.Revision != arrText(mapping, "revision") {
			return library, false
		}
	}
	return library, true
}

func (a *arrRoutes) localCandidate(submission media.Row, root any, reported string, tables arrTables) (string, string) {
	mapping := arrValue(root, "mapping")
	if mapping == nil {
		if !arrSameDirectory(arrText(root, "path"), arrText(root, "device"), arrText(root, "inode")) {
			return "", fmt.Sprintf("The %s root folder no longer resolves to the reviewed Lantern library folder. Review the %s route again.", tables.app, tables.app)
		}
		return reported, ""
	}
	libraries, mappings := a.scopeFacts()
	current := mappings.current(scanText(submission, "target_id"), arrText(mapping, "arrRoot"))
	if current == nil || current.Revision != arrText(mapping, "revision") {
		return "", fmt.Sprintf("The %s path mapping changed since the route was reviewed. Nothing was catalogued; review the %s route again.", tables.app, tables.app)
	}
	library := arrLibrary(libraries, current.LibraryID)
	kind := "movies"
	if tables.series {
		kind = "series"
	}
	if !arrUsableLibrary(library, kind) {
		return "", "The mapped Lantern library is unavailable."
	}
	return library.Physical + strings.TrimPrefix(reported, arrRemoteKey(arrText(root, "path"))), ""
}

func (a *arrRoutes) bridgeFile(access acquisitionAccess, title media.Row, translation any, tables arrTables, file any, source arrFileSource) (arrBridge, error) {
	root := arrValue(translation, "root")
	rootPath := arrRemoteKey(arrText(root, "path"))
	reported := arrText(file, "path")
	if !filepath.IsAbs(reported) || strings.ContainsRune(reported, 0) || filepath.Clean(reported) != reported || !arrRemoteInside(rootPath, reported) {
		message := "Radarr reports this film’s file outside the reviewed root folder. Lantern did not catalogue it."
		if tables.series {
			message = source.label + " is outside the reviewed root folder. Lantern did not catalogue it."
		}
		return arrBridge{"review", message}, nil
	}
	candidate, problem := a.localCandidate(source.submission, root, reported, tables)
	if problem != "" {
		return arrBridge{"review", problem}, nil
	}
	library, ok := a.reviewedRoot(source.submission, root, tables)
	if !ok {
		return arrBridge{"review", fmt.Sprintf("The Lantern library for this %s root folder is unavailable or changed.", tables.app)}, nil
	}
	actual, err := media.Realpath(candidate)
	if err != nil {
		message := "Radarr reports a file Lantern cannot see in its library yet."
		if tables.series {
			message = source.label + " is not visible in Lantern’s library yet."
		}
		return arrBridge{"waiting", message}, nil
	}
	if !arrLocalInside(library.Physical, actual) {
		return arrBridge{"review", source.label + " resolves outside the Lantern library. Lantern did not catalogue it."}, nil
	}
	stat, err := statPath(actual)
	if err != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG || float64(stat.Size) != arrNumber(file, "size") {
		message := "The file in Lantern’s library does not match the size Radarr reports yet."
		if tables.series {
			message = source.label + " in Lantern’s library does not match the size Sonarr reports yet."
		}
		return arrBridge{"waiting", message}, nil
	}
	return a.proveLocal(access, title, actual, library, func() bool {
		_, ok := a.reviewedRoot(source.submission, root, tables)
		return ok
	}, tables, source)
}

func (a *arrRoutes) proveCataloguedMovie(access acquisitionAccess, title, submission media.Row) (arrBridge, error) {
	var rows []media.Row
	err := access.read(func(s *api.Scope) error {
		var err error
		rows, err = scanAll(s, "SELECT * FROM files WHERE title_id=? AND episode_id IS NULL AND present=1", title["id"].JS())
		return err
	})
	if err != nil {
		return arrBridge{}, err
	}
	if len(rows) != 1 {
		return arrBridge{"review", "This film has several catalogued files. Lantern cannot tell which one fulfils the request; review them before it is counted as fulfilled."}, nil
	}
	actual, err := media.Realpath(scanText(rows[0], "path"))
	if err != nil {
		return arrBridge{"waiting", "The catalogued file for this film is not readable now."}, nil
	}
	for _, library := range a.env.Media.Resolve().Libraries {
		if library.Physical == "" || !library.Online || library.Problem != "" || !arrLocalInside(library.Physical, actual) {
			continue
		}
		_, device, inode, err := arrStat(library.Physical)
		if err != nil {
			break
		}
		return a.proveLocal(access, title, actual, library, func() bool {
			return arrSameDirectory(library.Physical, device, inode)
		}, radarrTables, arrFileSource{submission: submission, label: "The catalogued file"})
	}
	return arrBridge{"review", "The catalogued file for this film is not inside an available Lantern library."}, nil
}

func (a *arrRoutes) localBinding(s *api.Scope, titleID, actual, episode string, stat syscall.Stat_t) (media.Row, error) {
	resolver := media.NewPointResolver(a.env.Media, s)
	if _, err := resolver.MediaPath(actual); err != nil {
		var refusal *media.Refusal
		if errors.As(err, &refusal) {
			return nil, api.Fail(refusal.Status, refusal.Message)
		}
		return nil, err
	}
	guard := acquisitionPreparedFile{path: actual, stat: stat}
	if err := acquisitionWholeFile(s, guard); err != nil {
		if sourceMessage(err, "") == acquisitionCombinedFile {
			return nil, api.Fail(409, "This file is a registered combined episode source, so Lantern did not catalogue it as a film.")
		}
		return nil, err
	}
	bound, err := scanAll(s, "SELECT * FROM files WHERE path=?", actual)
	if err != nil {
		return nil, err
	}
	if len(bound) > 1 || len(bound) == 1 && (scanText(bound[0], "title_id") != titleID || bound[0]["episode_id"].JS() != downloadNullable(episode)) {
		message := "Lantern’s library already catalogues this file under another title. Correct the file binding before Lantern links it to this request."
		if episode != "" {
			message = "Lantern’s library already catalogues this file under another title or episode. Correct the file binding before Lantern links it to this request."
		}
		return nil, api.Fail(409, message)
	}
	if episode != "" {
		found, err := present(s.QueryRow("SELECT 1 FROM files WHERE episode_id=? AND present=1 AND path<>? LIMIT 1", episode, actual))
		if err != nil {
			return nil, err
		}
		if found {
			return nil, api.Fail(409, "This episode already has another Lantern version. Sonarr would manage its folder, so Lantern did not link this file.")
		}
	} else {
		rows, err := scanAll(s, "SELECT path FROM files WHERE title_id=? AND present=1 AND path<>?", titleID, actual)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			dir, sibling := filepath.Dir(actual), scanText(row, "path")
			if arrLocalInside(dir, sibling) || filepath.Dir(sibling) == dir {
				return nil, api.Fail(409, "This film’s folder also holds other Lantern versions. Radarr would manage that folder, so Lantern did not link its file.")
			}
		}
	}
	if len(bound) == 0 {
		return nil, nil
	}
	return bound[0], nil
}

func arrLocalMedia(body any, titleKind, label string, policy downloadJobPolicy) (int, float64, string) {
	var video any
	tags := []string{}
	for _, stream := range arrList(body, "streams") {
		switch arrText(stream, "codec_type") {
		case "video":
			if video == nil && !vod.Truthy(arrValue(arrValue(stream, "disposition"), "attached_pic")) {
				video = stream
			}
		case "audio":
			tags = append(tags, strings.ToLower(arrText(arrValue(stream, "tags"), "language")))
		}
	}
	duration := api.Number(arrValue(arrValue(body, "format"), "duration"))
	if !vod.Truthy(duration) {
		duration = api.Number(arrValue(video, "duration"))
	}
	width, height := api.Number(arrValue(video, "width")), api.Number(arrValue(video, "height"))
	if video == nil || !(duration > 0) || !(width > 0) || !(height > 0) {
		return 0, 0, label + " has no valid video stream, duration or dimensions. Lantern did not count it."
	}
	nominal := vod.ResolutionHeight(width, height)
	if nominal < api.Number(policy.MinHeight) || policy.MaxHeight != nil && nominal > api.Number(policy.MaxHeight) {
		item := "film’s"
		if titleKind == "series" {
			item = "series’"
		}
		return 0, 0, fmt.Sprintf("%s is %dp, outside this %s resolution policy. Lantern did not count it.", label, int(nominal), item)
	}
	if policy.Audio == "blocked" {
		return 0, 0, strings.Join(policy.Reasons, " ")
	}
	if len(tags) == 0 {
		return 0, 0, label + " has no audio stream. Lantern did not count it."
	}
	if policy.Audio == "pt-PT" {
		if !slices.Contains(tags, "pt-pt") && !slices.Contains(tags, "pt_pt") {
			return 0, 0, label + " does not show Portugal Portuguese audio. Lantern did not count it; verify the file before linking it."
		}
	} else if !acquisitionAudioMatches(tags, policy.OriginalLanguage) {
		return 0, 0, label + " does not show " + strings.ToUpper(policy.OriginalLanguage) + " audio. Lantern did not count it; verify the file before linking it."
	}
	return int(nominal), duration, ""
}

func (a *arrRoutes) proveLocal(access acquisitionAccess, title media.Row, actual string, library media.Library, rootReviewed func() bool, tables arrTables, source arrFileSource) (arrBridge, error) {
	mime := arrMIME[strings.ToLower(filepath.Ext(actual))]
	if mime == "" {
		return arrBridge{"review", source.label + " is not a video format Lantern catalogues."}, nil
	}
	var bound media.Row
	titleID := scanText(title, "id")
	stat, err := statPath(actual)
	if err != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return arrBridge{"review", media.MessageGone}, nil
	}
	err = access.read(func(s *api.Scope) error {
		var err error
		bound, err = a.localBinding(s, titleID, actual, source.episode, stat)
		return err
	})
	if err != nil {
		var failure *api.Error
		if errors.As(err, &failure) {
			return arrBridge{"review", failure.Message}, nil
		}
		return arrBridge{}, err
	}
	identity := scanIdentityOf(stat)
	proof := arrFileProof{actual, identity.device, identity.inode, identity.size, identity.mtime}
	fileID := scanText(bound, "id")
	if fileID == "" {
		fileID = "file-" + digestText(actual)[:24]
	}
	checkActor := func(s *api.Scope) error { return s.RequireAcquisitionAdministrator() }
	claim, err := access.claim(access.ctx, "import", []api.ClaimResource{
		api.FileScope(fileID, library.ID, uint64(stat.Dev), stat.Ino),
	}, checkActor)
	if err != nil {
		return arrBridge{}, err
	}
	defer claim.Release()
	result, err := a.inspectAndCommitArrFile(access, title, actual, library, rootReviewed, tables, source, claim, stat, proof, fileID, mime)
	if failure := new(api.Error); errors.As(err, &failure) && failure.Status == 409 {
		message := failure.Message
		if !rootReviewed() {
			message = "The reviewed library folder changed while Lantern was reading the file."
		}
		return arrBridge{"waiting", message}, nil
	}
	return result, err
}

func (a *arrRoutes) inspectAndCommitArrFile(access acquisitionAccess, title media.Row, actual string, library media.Library, rootReviewed func() bool, tables arrTables, source arrFileSource, claim *api.Claim, stat syscall.Stat_t, proof arrFileProof, fileID, mime string) (arrBridge, error) {
	check := func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		return claim.Check(s)
	}
	body, err := a.acquisition.probeAcquisitionFile(access, library.Physical, acquisitionPreparedFile{path: actual, stat: stat, claim: claim}, check)
	if err != nil {
		if sourceMessage(err, "") == acquisitionChangedFile {
			err = api.Fail(409, "The file changed while Lantern was reading it. Lantern will check it again.")
		}
		return arrBridge{}, err
	}
	var policy downloadJobPolicy
	var signature string
	err = access.read(func(s *api.Scope) error {
		var err error
		policy, signature, err = downloadPolicyFor(s, title)
		return err
	})
	if err != nil {
		return arrBridge{}, err
	}
	height, duration, problem := arrLocalMedia(body, scanText(title, "kind"), source.label, policy)
	if problem != "" {
		return arrBridge{"nonconforming", problem}, nil
	}
	id, titleID := scanText(source.submission, "id"), scanText(title, "id")
	var message string
	err = access.write(func(w *api.Writing) error {
		if err := check(&w.Scope); err != nil {
			return err
		}
		owned, err := present(w.QueryRow("SELECT 1 FROM "+tables.submissions+" WHERE id=? AND resolved_at IS NULL", id))
		if err != nil {
			return err
		}
		item := "film"
		if tables.series {
			item = "series"
		}
		if !owned {
			return api.Fail(409, fmt.Sprintf("This %s was released from %s routing while Lantern was reading the file.", item, tables.app))
		}
		if err := tables.activeNativeWork(&w.Scope, titleID); err != nil {
			return err
		}
		if !rootReviewed() {
			return api.Fail(409, "The reviewed library folder changed while Lantern was reading the file.")
		}
		if current, ok := arrCatalogueIdentity(actual); !ok || current != proof {
			return api.Fail(409, "The file changed while Lantern was reading it. Lantern will check it again.")
		}
		current, err := arrPolicySignature(&w.Scope, titleID)
		if err != nil {
			return err
		}
		if current != signature {
			possessive := "film’s"
			if tables.series {
				possessive = "series’"
			}
			return api.Fail(409, fmt.Sprintf("The %s acquisition policy changed while Lantern was reading the file.", possessive))
		}
		bound, err := a.localBinding(&w.Scope, titleID, actual, source.episode, stat)
		if err != nil {
			return err
		}
		if bound != nil && scanText(bound, "id") != fileID {
			return api.Fail(409, "Lantern’s library catalogued this file differently while it was being read.")
		}
		if bound != nil {
			_, err = w.Exec("UPDATE files SET present=1 WHERE id=?", fileID)
		} else {
			_, err = w.Exec(`INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
				VALUES (?,?,?,?,?,?,?,1,'library',?)`, fileID, titleID, downloadNullable(source.episode), actual, mime, duration, fmt.Sprintf("%dp", height), library.ID)
		}
		if err != nil {
			return err
		}
		if _, err := w.Exec(`INSERT OR IGNORE INTO catalogued_file_identities (file_id,path,device,inode,size,mtime)
			VALUES (?,?,?,?,?,?)`, fileID, actual, proof.Device, proof.Inode, proof.Size, proof.Mtime); err != nil {
			return err
		}
		message, err = commitArrFile(w, tables, source, fileID, proof, height, signature)
		return err
	})
	return arrBridge{"available", message}, err
}

func commitArrFile(w *api.Writing, tables arrTables, source arrFileSource, fileID string, proof arrFileProof, height int, policy string) (string, error) {
	raw, err := jsjson.Marshal(proof)
	if err != nil {
		return "", err
	}
	id := scanText(source.submission, "id")
	details := jsjson.NewObject()
	kind, remote := "available", "radarrFileId"
	var message string
	if tables.series {
		message = "Lantern found " + source.label + " in its own library, read it and checked its resolution and audio."
		_, err = w.Exec("UPDATE arr_series_episodes SET file_id=?,proof=?,proof_policy=? WHERE submission_id=? AND episode_id=?",
			fileID, string(raw), policy, id, source.episode)
		details.Set("episodeId", source.episode)
		kind, remote = "episode-available", "sonarrFileId"
	} else {
		label := "the film’s file"
		if source.remoteFileID != nil {
			label = source.label
		}
		message = "Lantern found " + label + " in its own library, read it and checked its resolution and audio. The film is available."
		_, err = w.Exec("UPDATE arr_submissions SET state='available',file_id=?,proof=?,proof_policy=?,progress=NULL,message=?,updated_at=? WHERE id=? AND resolved_at IS NULL",
			fileID, string(raw), policy, message, w.Now(), id)
	}
	if err != nil {
		return "", err
	}
	details.Set("fileId", fileID)
	details.Set(remote, source.remoteFileID)
	details.Set("height", height)
	details.Set("policy", policy)
	return message, tables.addEvent(w, id, kind, message, details)
}
