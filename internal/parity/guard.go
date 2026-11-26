package parity

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"os"
)

func endpoints(ctx context.Context, base *url.URL) (map[string]bool, error) {
	port := base.Port()
	if port == "" {
		port = "80"
		if base.Scheme == "https" {
			port = "443"
		}
	}
	addresses, err := net.DefaultResolver.LookupHost(ctx, base.Hostname())
	if err != nil {
		return nil, err
	}
	found := map[string]bool{}
	for _, address := range addresses {
		if ip := net.ParseIP(address); ip != nil {
			if v4 := ip.To4(); v4 != nil {
				ip = v4
			}
			found[net.JoinHostPort(ip.String(), port)] = true
			if ip.IsUnspecified() {
				found["unspecified:"+port] = true
			}
		}
	}
	return found, nil
}

func GuardWrites(ctx context.Context, spec Spec, a, b *Target, databaseA, databaseB string) error {
	if !spec.Writes() {
		return nil
	}
	left, errA := endpoints(ctx, a.Base)
	right, errB := endpoints(ctx, b.Base)
	if errA != nil || errB != nil {
		return fmt.Errorf("the request file writes, and the targets cannot be resolved to check that they are different servers: %v %v", errA, errB)
	}
	for endpoint := range left {
		if right[endpoint] {
			return fmt.Errorf("the request file writes, and -a and -b both reach %s: every write would be applied twice to one server", endpoint)
		}
	}
	if databaseA == "" || databaseB == "" {
		return fmt.Errorf("the request file changes state, so give -db-a and -db-b: the database file behind each target, two copies of one snapshot")
	}
	infoA, errA := os.Stat(databaseA)
	infoB, errB := os.Stat(databaseB)
	if errA != nil || errB != nil {
		return fmt.Errorf("the request file changes state, and a database file cannot be read: %v %v", errA, errB)
	}
	if os.SameFile(infoA, infoB) {
		return fmt.Errorf("the request file writes, and -db-a and -db-b are the same database file: replay the writes on two copies of one snapshot")
	}
	return nil
}
