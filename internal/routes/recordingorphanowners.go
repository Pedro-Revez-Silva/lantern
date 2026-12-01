package routes

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
)

type orphanClaimResource struct {
	Ordinal int    `json:"ordinal"`
	Scope   string `json:"scope"`
	Target  string `json:"target_id"`
	Library string `json:"library_id"`
	Device  string `json:"device"`
	Inode   string `json:"inode"`
}

func orphanClaimResources(items []recordingcleanup.JournalItem) []orphanClaimResource {
	resources := make([]orphanClaimResource, len(items))
	for i, item := range items {
		resources[i] = orphanClaimResource{i, "asset", item.Hash, api.ArchiveScopeID, item.Identity.Device, item.Identity.Inode}
	}
	return resources
}

func canonicalOrphanEvidence(value any, text string) bool {
	serialized, err := jsjson.Marshal(value)
	return err == nil && string(serialized) == text
}

func checkOrphanClaimResources(q recordingQueries, id string, expected []orphanClaimResource) (bool, error) {
	rows, err := scanRows(q, `SELECT ordinal,scope,target_id,library_id,device,inode
		FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal LIMIT 9`, id)
	if err != nil || len(rows) != len(expected) {
		return false, err
	}
	for i, row := range rows {
		e := expected[i]
		if row["ordinal"].JS() != float64(e.Ordinal) || row["scope"].JS() != e.Scope || row["target_id"].JS() != e.Target ||
			row["library_id"].JS() != e.Library || row["device"].JS() != e.Device || row["inode"].JS() != e.Inode {
			return false, nil
		}
	}
	return true, nil
}

type orphanClaimWitness struct {
	claim   recordingcleanup.ClaimIdentity
	plan    recordingcleanup.OrphanOwnerPlan
	row     media.Row
	binding recordingcleanup.OrphanArchiveBinding
}

func orphanClaimFromRow(row media.Row, expected recordingcleanup.OrphanArchiveBinding, purge bool) (orphanClaimWitness, bool) {
	out := orphanClaimWitness{
		claim: recordingcleanup.ClaimIdentity{ID: scanText(row, "claim_id"), Owner: scanText(row, "owner")},
		row:   row,
	}
	binding, plan, resources := scanText(row, "binding"), scanText(row, "plan"), scanText(row, "resources")
	if len(binding) > 8192 || len(plan) > 16384 || len(resources) > 8192 ||
		json.Unmarshal([]byte(binding), &out.binding) != nil || json.Unmarshal([]byte(plan), &out.plan) != nil {
		return out, false
	}
	valid := out.binding == expected && out.binding.Archive == scanText(row, "archive") &&
		out.plan.Archive == out.binding.Archive && out.plan.Operation == scanText(row, "operation") &&
		(out.plan.Action == "purge") == purge && out.plan.Valid(out.claim) &&
		canonicalOrphanEvidence(out.binding, binding) && canonicalOrphanEvidence(out.plan, plan) &&
		canonicalOrphanEvidence(orphanClaimResources(out.plan.Items), resources)
	return out, valid
}

func (w orphanClaimWitness) matches(q recordingQueries, now int64) (bool, error) {
	return w.matchesLease(q, now, false)
}

func (w orphanClaimWitness) matchesLease(q recordingQueries, now int64, live bool) (bool, error) {
	owner, err := firstRow(q, "SELECT * FROM recording_orphan_claims WHERE claim_id=?", w.claim.ID)
	if err != nil || !reflect.DeepEqual(owner, w.row) {
		return false, err
	}
	claim, err := firstRow(q, "SELECT * FROM media_claims WHERE id=?", w.claim.ID)
	if err != nil || claim == nil {
		return false, err
	}
	at, valid := cleanupRevision(owner["at"].JS())
	lease, validLease := cleanupRevision(claim["lease_until"].JS())
	if !valid || !validLease || lease < at || (lease > now) != live || owner["at"].JS() != claim["created_at"].JS() ||
		scanText(claim, "owner") != w.claim.Owner || scanText(claim, "kind") != "lifecycle" {
		return false, nil
	}
	return checkOrphanClaimResources(q, w.claim.ID, orphanClaimResources(w.plan.Items))
}

func settleOrphanOwners(r *api.Request, archive *recordingcleanup.Archive, operations []string, purge bool) (int, error) {
	if len(operations) == 0 {
		return 0, nil
	}
	if len(operations) > 32 {
		return 0, api.Fail(400, "Choose at most 32 exact orphan operations to reconcile.")
	}
	args := make([]any, 1, len(operations)+1)
	args[0] = r.Now()
	ids := map[string]bool{}
	for _, id := range operations {
		if !fileeffects.ValidID(id) || ids[id] {
			return 0, api.Fail(400, "Choose at most 32 exact orphan operations to reconcile.")
		}
		ids[id] = true
		args = append(args, id)
	}
	binding, err := archive.OrphanBinding()
	if err != nil {
		return 0, orphanArchiveError(err)
	}
	var rows []media.Row
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		var err error
		rows, err = scanRows(s, `SELECT k.* FROM recording_orphan_claims k JOIN media_claims c
			ON c.id=k.claim_id WHERE c.lease_until<=? AND k.operation IN (`+strings.TrimSuffix(strings.Repeat("?,", len(operations)), ",")+
			") ORDER BY k.at,k.claim_id LIMIT 32", args...)
		return err
	})
	if err != nil {
		return 0, err
	}
	var retired int
	for _, row := range rows {
		witness, ok := orphanClaimFromRow(row, binding, purge)
		if !ok || !archive.MatchesOrphanOwner(witness.plan, witness.claim) {
			continue
		}
		err := r.WriteEphemeral(func(w *api.Writing) error {
			if err := recordingAdmin(&w.Scope); err != nil {
				return err
			}
			current, err := archive.OrphanBinding()
			if err != nil || current != binding {
				return orphanArchiveError(errors.Join(recordingcleanup.ErrArchiveOwnership, err))
			}
			identity, err := orphanArchiveID(&w.Scope, binding.Root)
			if err != nil || identity != binding.Archive {
				return api.Fail(409, "Orphan media protection changed or expired. Review again.")
			}
			valid, err := witness.matches(w, w.Now())
			if err != nil || !valid {
				return err
			}
			result, err := w.Exec("DELETE FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?",
				witness.claim.ID, witness.claim.Owner, w.Now())
			if err != nil {
				return err
			}
			n, err := result.RowsAffected()
			if err == nil {
				retired += int(n)
			}
			return err
		})
		if err != nil {
			return retired, err
		}
	}
	return retired, nil
}
