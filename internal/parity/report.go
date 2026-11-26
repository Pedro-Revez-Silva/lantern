package parity

import (
	"fmt"
	"io"
)

func Print(out io.Writer, results []Result, baseA, baseB string) int {
	fmt.Fprintf(out, "a = %s\nb = %s\n\n", RedactURL(baseA), RedactURL(baseB))
	different := 0
	for _, result := range results {
		verdict := "same"
		if len(result.Differences) > 0 {
			verdict = "DIFF"
			different++
		}
		fmt.Fprintf(out, "%-4s  %-7s %-45s a=%d b=%d  %s\n", verdict, result.Request.Method, RedactURL(result.Request.Path), result.StatusA, result.StatusB, result.Request.Name)
		for _, line := range result.Differences {
			fmt.Fprintf(out, "        %s\n", line)
		}
		for _, line := range result.Known {
			fmt.Fprintf(out, "        known: %s\n", line)
		}
	}
	fmt.Fprintf(out, "\n%d requests, %d with differences\n", len(results), different)
	return different
}
