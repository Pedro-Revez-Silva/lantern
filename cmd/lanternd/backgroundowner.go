package main

import (
	"fmt"
	"slices"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"
)

func backgroundSelection(env nodeenv.Options, chosen api.Selection) (bool, error) {
	owner := env.BackgroundWorkOwner
	if owner != "" && owner != "node" && owner != "lanternd" {
		return false, fmt.Errorf("%s must be node or lanternd", backgroundjobs.OwnerVariable)
	}
	here := owner == "lanternd"
	if here != slices.Contains(chosen.Groups, routes.BackgroundWorkGroup) {
		return false, fmt.Errorf("%s and %s=lanternd must be selected together", routes.BackgroundWorkGroup, backgroundjobs.OwnerVariable)
	}
	if here && env.Demo {
		return false, fmt.Errorf("%s=lanternd requires LANTERN_DEMO=false", backgroundjobs.OwnerVariable)
	}
	return here, nil
}
