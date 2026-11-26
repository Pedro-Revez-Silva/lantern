import androidx.media3.common.C;
import androidx.media3.common.DataReader;
import androidx.media3.common.Format;
import androidx.media3.common.util.ParsableByteArray;
import androidx.media3.common.util.TimestampAdjuster;
import androidx.media3.extractor.DefaultExtractorInput;
import androidx.media3.extractor.Extractor;
import androidx.media3.extractor.ExtractorOutput;
import androidx.media3.extractor.PositionHolder;
import androidx.media3.extractor.SeekMap;
import androidx.media3.extractor.TrackOutput;
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory;
import androidx.media3.exoplayer.hls.DefaultHlsExtractorFactory;
import androidx.media3.exoplayer.hls.HlsExtractorFactory;
import androidx.media3.exoplayer.hls.HlsMediaChunkExtractor;
import androidx.media3.exoplayer.analytics.PlayerId;
import android.net.Uri;
import java.util.Collections;
import local.lantern.client.playback.SnapshotHlsExtractorFactory;
import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Owned-emulator regression driver for the production snapshot extractor factory.
 * Arguments: default|snapshot, true|false (subtitle extraction), then TS files.
 * Uses real Android and pinned Media3 classes; no renderer, network or app state.
 */
public final class SnapshotExtractorProbe {
  static final class Track implements TrackOutput {
    final int type;
    String mime = "";
    final List<Long> times = new ArrayList<>();
    final List<Integer> sizes = new ArrayList<>();
    Track(int type) { this.type = type; }
    public void format(Format format) { mime = format.sampleMimeType; }
    public int sampleData(DataReader reader, int length, boolean allowEnd, int part) throws IOException {
      int n = reader.read(new byte[Math.min(length, 16384)], 0, Math.min(length, 16384));
      if (n == -1 && !allowEnd) throw new EOFException();
      return n;
    }
    public void sampleData(ParsableByteArray data, int length, int part) { data.skipBytes(length); }
    public void sampleMetadata(long timeUs, int flags, int size, int offset, CryptoData crypto) {
      times.add(timeUs); sizes.add(size);
    }
  }
  static final class Output implements ExtractorOutput {
    final Map<Integer, Track> tracks = new LinkedHashMap<>();
    public TrackOutput track(int id, int type) {
      Track result = tracks.get(id);
      if (result == null) { result = new Track(type); tracks.put(id, result); }
      if (result.type != type) throw new AssertionError("track type changed");
      return result;
    }
    public void endTracks() {}
    public void seekMap(SeekMap map) {}
    int videos() {
      int n = 0;
      for (Track t : tracks.values()) if (t.type == C.TRACK_TYPE_VIDEO) n += t.times.size();
      return n;
    }
  }
  public static void main(String[] args) throws Exception {
    if (args.length < 3) throw new IllegalArgumentException("factory, subtitle mode, TS files required");
    HlsExtractorFactory factory;
    if (args[0].equals("default")) factory = new DefaultHlsExtractorFactory();
    else if (args[0].equals("snapshot")) factory = new SnapshotHlsExtractorFactory();
    else throw new IllegalArgumentException("unknown factory");
    boolean subtitles = Boolean.parseBoolean(args[1]);
    factory.experimentalParseSubtitlesDuringExtraction(subtitles);
    TimestampAdjuster timestamps = new TimestampAdjuster(0);
    Format format = new Format.Builder().setCodecs("avc1.42c01e,mp4a.40.2").build();
    HlsMediaChunkExtractor extractor = null;
    Output output = new Output();
    JSONArray segments = new JSONArray();
    for (int index = 2; index < args.length; index++) {
      String path = args[index];
      byte[] bytes = Files.readAllBytes(Paths.get(path));
      ByteArrayInputStream stream = new ByteArrayInputStream(bytes);
      DefaultExtractorInput input = new DefaultExtractorInput(stream::read, 0, bytes.length);
      if (extractor == null) {
        extractor = factory.createExtractor(Uri.parse("file:///fixture.ts"), format, null, timestamps,
            Collections.singletonMap("Content-Type", Collections.singletonList("video/mp2t")),
            input, PlayerId.UNSET);
        extractor.init(output);
        if (!extractor.isReusable()) throw new AssertionError("TS extractor not reusable");
      }
      int before = output.videos();
      int reads = 0;
      while (true) {
        boolean more = extractor.read(input);
        reads++;
        if (!more) break;
        if (reads > bytes.length + 2) {
          throw new AssertionError("unexpected extractor result/loop");
        }
      }
      if (input.getPosition() != bytes.length) throw new AssertionError("not fully read");
      segments.put(new JSONObject().put("file", Paths.get(path).getFileName().toString())
          .put("bytes", bytes.length).put("reads", reads).put("newVideoSamples", output.videos() - before)
          .put("videoSamples", output.videos()));
    }
    JSONArray tracks = new JSONArray();
    for (Map.Entry<Integer, Track> entry : output.tracks.entrySet()) {
      Track t = entry.getValue();
      tracks.put(new JSONObject().put("id", entry.getKey()).put("type", t.type).put("mime", t.mime)
          .put("timesUs", new JSONArray(t.times)).put("sizes", new JSONArray(t.sizes)));
    }
    System.out.println(new JSONObject().put("version", "1.11.1").put("mode", "HLS")
        .put("factory", args[0]).put("subtitleExtraction", subtitles)
        .put("segments", segments).put("tracks", tracks).toString());
  }
}
