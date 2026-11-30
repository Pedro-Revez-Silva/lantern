package mediaproc

import (
	"slices"
	"testing"
)

func TestProviderProbeArgumentsMatchNode(t *testing.T) {
	runner := new(Runner)
	for _, fixture := range []struct {
		fmp4 bool
		want []string
	}{
		{
			true,
			[]string{"ffprobe", "-v", "error", "-max_alloc", "67108864", "-protocol_whitelist", "pipe", "-f", "mp4",
				"-enable_drefs", "0", "-ignore_editlist", "0", "-probesize", "64",
				"-show_entries", "stream=index,id,codec_type,codec_name:packet=stream_index,pts,dts,size,flags,data_hash",
				"-show_data_hash", "MD5", "-of", "json", "-i", "pipe:0"},
		},
		{
			false,
			[]string{"ffprobe", "-v", "error", "-max_alloc", "67108864", "-protocol_whitelist", "pipe", "-f", "mpegts",
				"-err_detect", "crccheck+bitstream+buffer", "-probesize", "64", "-analyzeduration", "12000000",
				"-count_frames", "-count_packets", "-show_streams", "-show_programs", "-show_data", "-show_frames",
				"-show_entries", "frame=stream_index,pts", "-of", "json", "-i", "pipe:0"},
		},
	} {
		got, err := runner.Preview(providerProbe(make([]byte, 64), fixture.fmp4))
		if err != nil || !slices.Equal(got, fixture.want) {
			t.Fatalf("got %q, want %q (%v)", got, fixture.want, err)
		}
	}
}
