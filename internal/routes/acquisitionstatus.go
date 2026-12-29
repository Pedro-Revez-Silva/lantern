package routes

import (
	"lantern/internal/nodeenv"
)

func acquisitionConnected(q recordingQueries, env nodeenv.Options) (bool, error) {
	if env.Standalone && !env.NativeAcquisition {
		return false, nil
	}
	if env.AcquisitionReady {
		return true, nil
	}
	return arrRouteConnected(q, env)
}

func arrRouteConnected(q recordingQueries, env nodeenv.Options) (bool, error) {
	targets, _ := arrTargetConfiguration(env.ArrTargets)
	for _, route := range []struct{ table, condition string }{
		{"arr_routes", "kind='movie' AND tier='standard'"},
		{"arr_series_routes", "kind='series' AND tier='standard'"},
	} {
		exists, err := present(q.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", route.table))
		if err != nil {
			return false, err
		}
		if !exists {
			continue
		}
		row, err := firstRow(q, "SELECT target_id FROM "+route.table+" WHERE "+route.condition+" LIMIT 1")
		if err != nil {
			return false, err
		}
		if row == nil {
			continue
		}
		targetID := scanText(row, "target_id")
		for _, target := range targets {
			if target.id == targetID {
				return true, nil
			}
		}
	}
	return false, nil
}
