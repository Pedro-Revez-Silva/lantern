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
	targets, problems := arrTargetConfiguration(env.ArrTargets)
	for _, route := range []struct{ table, condition, app string }{
		{"arr_routes", "kind='movie' AND tier='standard'", "radarr"},
		{"arr_series_routes", "kind='series' AND tier='standard'", "sonarr"},
	} {
		exists, err := present(q.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", route.table))
		if err != nil {
			return false, err
		}
		if !exists {
			continue
		}
		rows, err := scanRows(q, "SELECT target_id, config_revision FROM "+route.table+" WHERE "+route.condition)
		if err != nil {
			return false, err
		}
		for _, row := range rows {
			target, err := configuredArrTarget(targets, problems, scanText(row, "target_id"))
			if err != nil {
				continue
			}
			if target.app == route.app && target.revision == scanText(row, "config_revision") {
				return true, nil
			}
		}
	}
	return false, nil
}
