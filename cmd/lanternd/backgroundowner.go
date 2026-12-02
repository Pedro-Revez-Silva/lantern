package main

import (
	"context"
	"errors"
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
	if here && env.Demo && !env.Standalone {
		return false, fmt.Errorf("%s=lanternd requires LANTERN_DEMO=false", backgroundjobs.OwnerVariable)
	}
	if here && env.AcquisitionReady && !env.NativeAcquisition {
		return false, errors.New("downloading is configured through LANTERN_PROWLARR_URL, LANTERN_PROWLARR_KEY and the selected downloader")
	}
	if here && env.ArrConfigured && !env.NativeArr {
		return false, errors.New("downloading is configured through LANTERN_ARR_TARGETS")
	}
	return here, nil
}

func rejectUnownedBackgroundJobs(ctx context.Context, kernel *api.Kernel, files, guide bool) error {
	if !files && !guide {
		return nil
	}
	return kernel.BackgroundRead(ctx, func(b *api.Background) error {
		cfg, err := backgroundjobs.ReadConfig(b)
		if err != nil {
			return err
		}
		var pending bool
		err = b.QueryRow(`SELECT EXISTS(SELECT 1 FROM background_jobs WHERE state IN ('queued','waiting','retry','running','review')
			AND ((? AND kind IN ('library','acquire','upgrade')) OR (? AND kind='iptv')))`, files, guide).Scan(&pending)
		if err != nil {
			return err
		}
		if pending || files && (cfg.Library || cfg.Acquisition) || guide && cfg.IPTV {
			return errors.New("scheduled or pending jobs require the file and TV owners to run background work")
		}
		return nil
	})
}
