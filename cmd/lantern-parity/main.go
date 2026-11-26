package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"

	"lantern/internal/parity"
)

type variables map[string]string

func (v variables) String() string { return "" }

func (v variables) Set(value string) error {
	name, content, ok := strings.Cut(value, "=")
	if !ok || name == "" {
		return errors.New("use -var name=value")
	}
	v[name] = content
	return nil
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("lantern-parity", flag.ContinueOnError)
	flags.SetOutput(stderr)
	baseA := flags.String("a", "", "base URL of the reference target, such as http://127.0.0.1:4318")
	baseB := flags.String("b", "", "base URL of the target under test, such as http://127.0.0.1:4317")
	file := flags.String("requests", "", "JSON request file")
	databaseA := flags.String("db-a", "", "database file behind -a, for the request file's rows comparison after the requests")
	databaseB := flags.String("db-b", "", "database file behind -b, for the request file's rows comparison after the requests")
	vars := variables{}
	flags.Var(vars, "var", "value for a {{name}} placeholder in the request file, as name=value (repeatable)")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if *baseA == "" || *baseB == "" || *file == "" {
		fmt.Fprintln(stderr, "lantern-parity: -a, -b and -requests are required")
		flags.Usage()
		return 2
	}
	spec, err := parity.LoadFile(*file, vars)
	if err != nil {
		fmt.Fprintf(stderr, "lantern-parity: %v\n", err)
		return 2
	}
	a, errA := parity.NewTarget("a", *baseA)
	b, errB := parity.NewTarget("b", *baseB)
	if err := errors.Join(errA, errB); err != nil {
		fmt.Fprintf(stderr, "lantern-parity: %v\n", err)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if (*databaseA == "") != (*databaseB == "") {
		fmt.Fprintln(stderr, "lantern-parity: give -db-a and -db-b together")
		return 2
	}
	if err := parity.GuardWrites(ctx, spec, a, b, *databaseA, *databaseB); err != nil {
		fmt.Fprintf(stderr, "lantern-parity: %v\n", err)
		return 2
	}
	results := parity.Run(ctx, spec, a, b)
	different := parity.Print(stdout, results, *baseA, *baseB)
	if *databaseA != "" {
		if len(spec.Rows) == 0 {
			fmt.Fprintln(stderr, "lantern-parity: -db-a and -db-b need a rows section in the request file")
			return 2
		}
		rows, err := parity.CompareRows(ctx, *databaseA, *databaseB, spec.Rows)
		if err != nil {
			fmt.Fprintf(stderr, "lantern-parity: %v\n", err)
			return 2
		}
		different += parity.PrintRows(stdout, rows, *databaseA, *databaseB)
	}
	if different > 0 {
		return 1
	}
	return 0
}
