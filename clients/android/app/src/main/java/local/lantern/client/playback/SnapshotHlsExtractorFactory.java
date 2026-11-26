package local.lantern.client.playback;

import android.net.Uri;
import android.util.SparseArray;
import androidx.annotation.OptIn;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.ParsableByteArray;
import androidx.media3.common.util.ExperimentalApi;
import androidx.media3.common.util.TimestampAdjuster;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.analytics.PlayerId;
import androidx.media3.exoplayer.hls.BundledHlsMediaChunkExtractor;
import androidx.media3.exoplayer.hls.DefaultHlsExtractorFactory;
import androidx.media3.exoplayer.hls.HlsExtractorFactory;
import androidx.media3.exoplayer.hls.HlsMediaChunkExtractor;
import androidx.media3.extractor.Extractor;
import androidx.media3.extractor.ExtractorInput;
import androidx.media3.extractor.ExtractorOutput;
import androidx.media3.extractor.PositionHolder;
import androidx.media3.extractor.text.DefaultSubtitleParserFactory;
import androidx.media3.extractor.text.SubtitleParser;
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory;
import androidx.media3.extractor.ts.PesReader;
import androidx.media3.extractor.ts.TsExtractor;
import androidx.media3.extractor.ts.TsPayloadReader;
import java.io.EOFException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/** Completes H264 samples at the end of Lantern's admitted snapshot TS segments. */
@UnstableApi
@OptIn(markerClass = ExperimentalApi.class)
public final class SnapshotHlsExtractorFactory implements HlsExtractorFactory {
  private final DefaultHlsExtractorFactory fallback = new DefaultHlsExtractorFactory();
  private SubtitleParser.Factory subtitleParserFactory = new DefaultSubtitleParserFactory();
  private boolean parseSubtitlesDuringExtraction;

  @Override
  public HlsMediaChunkExtractor createExtractor(
      Uri uri,
      Format format,
      List<Format> muxedCaptionFormats,
      TimestampAdjuster timestampAdjuster,
      Map<String, List<String>> responseHeaders,
      ExtractorInput input,
      PlayerId playerId)
      throws IOException {
    // Match the pinned default factory's TS codec and caption configuration.
    int flags = DefaultTsPayloadReaderFactory.FLAG_IGNORE_SPLICE_INFO_STREAM;
    List<Format> captions = muxedCaptionFormats;
    if (captions != null) {
      flags |= DefaultTsPayloadReaderFactory.FLAG_OVERRIDE_CAPTION_DESCRIPTORS;
    } else {
      captions = Collections.singletonList(
          new Format.Builder().setSampleMimeType(MimeTypes.APPLICATION_CEA608).build());
    }
    String codecs = format.codecs;
    if (codecs != null && !codecs.isEmpty()) {
      if (!MimeTypes.containsCodecsCorrespondingToMimeType(codecs, MimeTypes.AUDIO_AAC)) {
        flags |= DefaultTsPayloadReaderFactory.FLAG_IGNORE_AAC_STREAM;
      }
      if (!MimeTypes.containsCodecsCorrespondingToMimeType(codecs, MimeTypes.VIDEO_H264)) {
        flags |= DefaultTsPayloadReaderFactory.FLAG_IGNORE_H264_STREAM;
      }
    }
    Payloads payloads = new Payloads(new DefaultTsPayloadReaderFactory(flags, captions));
    Extractor extractor = new CompleteH264Extractor(
        new TsExtractor(
            TsExtractor.MODE_HLS,
            parseSubtitlesDuringExtraction ? 0 : TsExtractor.FLAG_EMIT_RAW_SUBTITLE_DATA,
            parseSubtitlesDuringExtraction ? subtitleParserFactory : SubtitleParser.Factory.UNSUPPORTED,
            timestampAdjuster,
            payloads,
            TsExtractor.DEFAULT_TIMESTAMP_SEARCH_BYTES),
        payloads);
    boolean isTs;
    try {
      input.resetPeekPosition();
      isTs = extractor.sniff(input);
    } catch (EOFException e) {
      isTs = false;
    } finally {
      input.resetPeekPosition();
    }
    if (!isTs) {
      return fallback.createExtractor(
          uri, format, muxedCaptionFormats, timestampAdjuster, responseHeaders, input, playerId);
    }
    return new BundledHlsMediaChunkExtractor(extractor, format, timestampAdjuster);
  }

  @Override
  public SnapshotHlsExtractorFactory setSubtitleParserFactory(SubtitleParser.Factory factory) {
    subtitleParserFactory = factory;
    fallback.setSubtitleParserFactory(factory);
    return this;
  }

  @Override
  public SnapshotHlsExtractorFactory experimentalParseSubtitlesDuringExtraction(boolean enabled) {
    parseSubtitlesDuringExtraction = enabled;
    fallback.experimentalParseSubtitlesDuringExtraction(enabled);
    return this;
  }

  @Override
  public SnapshotHlsExtractorFactory experimentalSetCodecsToParseWithinGopSampleDependencies(int flags) {
    fallback.experimentalSetCodecsToParseWithinGopSampleDependencies(flags);
    return this;
  }

  @Override
  public Format getOutputTextFormat(Format sourceFormat) {
    return fallback.getOutputTextFormat(sourceFormat);
  }

  private static final class Payloads implements TsPayloadReader.Factory {
    private final TsPayloadReader.Factory delegate;
    private final List<PesReader> h264 = new ArrayList<>();

    Payloads(TsPayloadReader.Factory delegate) {
      this.delegate = delegate;
    }

    @Override
    public SparseArray<TsPayloadReader> createInitialPayloadReaders() {
      return delegate.createInitialPayloadReaders();
    }

    @Override
    public TsPayloadReader createPayloadReader(int type, TsPayloadReader.EsInfo info) {
      TsPayloadReader reader = delegate.createPayloadReader(type, info);
      if (type == TsExtractor.TS_STREAM_TYPE_H264 && reader instanceof PesReader) {
        h264.add((PesReader) reader);
      }
      return reader;
    }
  }

  private static final class CompleteH264Extractor implements Extractor {
    private final Extractor delegate;
    private final Payloads payloads;
    private final List<PesReader> completeBeforeRead = new ArrayList<>();

    CompleteH264Extractor(Extractor delegate, Payloads payloads) {
      this.delegate = delegate;
      this.payloads = payloads;
    }

    @Override
    public int read(ExtractorInput input, PositionHolder seekPosition) throws IOException {
      // Media3 1.11.1's HLS EOF guard reparses scratch already reused for PTS/DTS.
      // Capture the parser's completion state first: that failed reparse can also
      // change its payload size. Never turn an incomplete bounded PES into EOF.
      completeBeforeRead.clear();
      for (PesReader reader : payloads.h264) {
        if (reader.canConsumeSynthesizedEmptyPusi(false)) {
          completeBeforeRead.add(reader);
        }
      }
      int result = delegate.read(input, seekPosition);
      if (result == RESULT_END_OF_INPUT) {
        for (PesReader reader : completeBeforeRead) {
          reader.consume(new ParsableByteArray(), TsPayloadReader.FLAG_PAYLOAD_UNIT_START_INDICATOR);
        }
      }
      return result;
    }

    @Override
    public boolean sniff(ExtractorInput input) throws IOException {
      return delegate.sniff(input);
    }

    @Override
    public void init(ExtractorOutput output) {
      delegate.init(output);
    }

    @Override
    public void seek(long position, long timeUs) {
      completeBeforeRead.clear();
      delegate.seek(position, timeUs);
    }

    @Override
    public void release() {
      delegate.release();
    }

    @Override
    public Extractor getUnderlyingImplementation() {
      return delegate.getUnderlyingImplementation();
    }
  }
}
