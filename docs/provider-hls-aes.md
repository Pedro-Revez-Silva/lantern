# AES-128 provider-HLS pause and rewind

The [provider pause buffer](provider-hls-timeshift.md) accepts full-segment
`METHOD=AES-128` encryption with an HTTP(S) identity key. It uses the existing
opt-in timeshift setting, cache reservation, leases and web/Samsung snapshot
controls. Ordinary live playback and DVR capture continue to read the current
provider head through their existing paths.

## Encryption contract

`EXT-X-KEY` applies to the following segments until another key declaration.
Lantern accepts AES-128-CBC with PKCS#7 padding, the default `identity` key
format (or explicit `KEYFORMAT="identity"`) and format version `"1"`.
An explicit IV is a hexadecimal integer of at most 128 bits. Without an IV,
the full supported media-sequence number is written big-endian into a
zero-padded 16-byte IV. It is never truncated to 32 bits. The existing
playlist parser's safe integer bound still applies.

`METHOD=NONE`, with no other attributes, returns subsequent segments to clear
media. Key changes and mixed clear/encrypted media are supported. URI,
method and IV changes on an already-seen sequence interrupt the buffer.
An explicit IV requires playlist version 2 or higher; explicit key-format
attributes require version 5 or higher. Attribute types and duplication are
validated; no unsupported attribute is silently ignored.

[Fragmented-MP4 media and initialization sections](provider-fmp4-timeshift.md#aes-128-initialization-maps-and-media) can also be encrypted as complete
resources. Each map retains its own declaring key and requires an explicit
IV; later media key changes do not alter it. Both keys are fetched afresh and
cleared after their separate decrypts. Map ciphertext is bounded to 64 KiB
plus 16 padding bytes, with the original 64 KiB plaintext bound. Only validated,
normalized clear TS is retained. DRM, SAMPLE-AES, AES-256 and session-key hints
remain refusals. Multiple variants, alternate tracks and catch-up remain
separate work.

## Key ownership and access

For every new encrypted segment, the sampler makes a fresh, direct key
request. A provider may rotate the bytes at the same URI. There is no key
cache and sampler key reads bypass the shared HLS read pool. Keys are never
written to disk, SQL, snapshots or public buffer status.

Key requests use the channel's existing configured origin allowlist and
HTTP authentication handling. Source binding and at least one currently
eligible unrestricted viewer are checked before every redirect hop, after
headers, and before and after each key-body pull. The segment's whole-read
deadline also bounds its key read. Stopping the slot, losing its final
eligible viewer, changing the source or closing the Store cancels the work.
Permissions are checked again before storing or publishing decrypted media.

A key response must be HTTP 200, uncompressed, cookie-free and exactly
16 raw bytes, including when streamed without Content-Length. Oversized,
truncated or malformed keys fail closed. `Cache-Control: private, no-store`
is accepted for keys because they are transient; the existing prohibition
on archiving private/no-store **media responses** remains in force. The
sampler-owned key buffer is zeroed after decryption or failure. This is
ordinary process memory, not a secure enclave or an assurance that every
copy inside the HTTP or crypto runtime is erased immediately.

## Media and resource bounds

Ciphertext is bounded to 8 MiB and must consist of complete nonempty AES
blocks. Decryption allocates at most one ciphertext-sized plaintext buffer;
padding is checked before any plaintext enters media validation. Only the
plaintext goes into the private partial segment file. Nothing is published
until all existing TS, SPS dimension/memory, H.264/AAC, decode, timing,
source, lease and reservation checks pass.

For streams without B-frames, retained segments exactly equal the provider's
decrypted MPEG-TS bytes. [Bounded B-frame audio alignment](provider-bframes.md)
runs after decryption and retains its existing validation, one-segment
lookahead and client-clock requirements. Snapshot manifests describe clear
media and contain neither key declarations nor provider key addresses.

CBC encryption does not authenticate the provider or prove the broadcast's
content. TLS, when configured by the operator, authenticates the HTTP
connection; successful padding alone never establishes that media is valid.
Failures return fixed, address-free explanations. No software fallback
publishes unvalidated plaintext.

## Evidence and limits

`tests/provider-hls-aes.test.ts` covers public NIST CBC vectors, every padding
length, malformed padding, parser types/version requirements, sequence IVs
above 32 bits and bounded maximum-size inputs. The production-route suite
`tests/provider-hls-aes-http.test.ts` uses generated rolling media and a
loopback key server. It verifies mixed clear/encrypted segments, explicit and
implicit IVs, rotating bytes at an unchanged URI, a one-variant master,
B-frame playback, exact source-frame decoding, key/format/padding refusals,
origin restrictions, key-wait revocation, overlap relabelling, preservation
of populated history/progress and cleanup. The initial focused run passes 22 checks; 73 affected Node and five affected web
checks also pass.

Independent review adds seven model and thirteen production-handler probes.
Its one diagnostic finding is fixed: unsuccessful key HTTP responses interrupt
the buffer as read failures, without claiming that the key has a bad length.
Seven new before/after checks fail on the original code and the full focused
files now pass 29/29. Rebuilt-image acceptance and real provider/browser/
physical Samsung decoding remain unestablished. The
existing client protocol is reused; these server tests do not substitute
for client decoder acceptance. Other accepted HLS shapes are unchanged.

The protocol reference is [RFC 8216](https://www.rfc-editor.org/rfc/rfc8216.html),
especially sections 4.2, 4.3.2.4, 5.1 and 5.2. The public CBC test vector is
from [NIST SP 800-38A, F.2.1](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38a.pdf).
