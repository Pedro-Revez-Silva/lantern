# Optional container runtime for reviewed subtitle requests

`Dockerfile.subtitle-owner` extends an already-built Lantern image with the
reviewed local Subtitler CLI, Python 3.12 and its direct dependencies,
OCR tools with English/Portuguese data, and Matroska tools. It inherits Lantern's Node runtime, non-root user,
entrypoint, healthcheck and application files. The standard `Dockerfile` and
`compose.yaml` retain their existing behavior.

The owner runs as a child of Lantern in the same container. The original fd 3
and the owner's media-job lock therefore reach its helpers without SSH or
`docker exec`. The image does not start a daemon, scan an inventory, fetch speech-model
weights or enable an administrator policy. Building it needs network access for
the existing Go and Python dependencies; model/provider/paid work is separate.

## Prepare the existing owner

Use a reviewed Subtitler checkout supporting `scoped-requests-v1`. Keep its
existing configuration and inventory. The optional Compose overlay mounts:

| Container path      | Existing operator input                                                            |
| ------------------- | ---------------------------------------------------------------------------------- |
| `/subtitler-config` | Config directory, read-only; `config.yaml` and optional provider configuration     |
| `/subtitler-state`  | Owner state directory containing `ownership.sqlite`, job locks, caches and archive |
| `/media`            | The reviewed media root, writable for exact sidecar publication                    |
| `/data`             | Existing Lantern volume, including request lifetime locks and temporary work       |

These host paths must exist and be accessible to uid/gid 1000. The overlay
refuses missing bind sources instead of creating empty replacements. Do not
change ownership recursively on an existing library to fit this recipe.

Owner inventory paths, the daemon's paths and these owner-request paths must
name the same files **using the same absolute path strings**. In particular,
the daemon and requests must share the same owner state directory and job-lock
files. A path map alone cannot make two differently named media paths share
Subtitler's per-media lock. If your daemon uses a different namespace, adapt
the mounts/configuration together before using requests; do not rebuild or
rewrite its inventory as part of enabling Lantern.

Keep Lantern's existing `LANTERN_LIBRARIES` or `LANTERN_MEDIA_ROOT` configured
for its mounted paths. This overlay supplies mounts; it does not register or
scan a library.

Set `management.state_dir: /subtitler-state`, the correct archive/providers
paths, `management.python: /usr/local/bin/python3`,
`management.script: /opt/subtitler/manager.py` and a writable disk-backed
`temp_dir`. The supplied `deploy/subtitle-owner.config.example.yaml` is an
off-by-default reference for a new setup; it is not a replacement for an
existing owner's config. Requests require an already inventoried exact file.

Across separate mounts the owner cannot rename the original caption into its
archive. It keeps the verified archive copy and retains that original inode
under a hidden `.subtitler-retained-<id>` name beside the caption instead.
These retained originals are not automatically pruned. This preserves writers
that still hold the old inode open.

Explicitly enable `management.enabled` and `management.requests.enabled` in
the owner's config when ready. Keep paid fallback and the request ceiling off
unless separately intended. Local transcription/verification can need model
downloads at run time; models are not bundled. The existing owner puts its
model cache under its state directory. The overlay forwards only `TMPDIR` and
`PYTHONDONTWRITEBYTECODE` by default; append any required secret **variable
names** to `LANTERN_SUBTITLE_OWNER_ENV`, supplying values through the existing
runtime env file. Never put secrets into build arguments or the image.

## Build and inspect before starting

For example, from the Lantern checkout, choose local image tags and the
reviewed sibling checkout, then build:

```sh
docker build -t lantern:subtitle-base .
export LANTERN_SUBTITLE_BASE_IMAGE=lantern:subtitle-base
export LANTERN_SUBTITLER_SOURCE=/absolute/path/to/reviewed/subtitler
export LANTERN_SUBTITLER_CONFIG_DIR=/absolute/path/to/existing/config
export LANTERN_SUBTITLER_STATE_DIR=/absolute/path/to/existing/owner-state
export LANTERN_SUBTITLE_MEDIA_ROOT=/absolute/path/to/reviewed/media
export LANTERN_IMAGE=lantern:local-subtitle-owner
docker compose -f compose.yaml -f compose.subtitle-owner.yaml config
docker compose -f compose.yaml -f compose.subtitle-owner.yaml build
```

Use an image digest for `LANTERN_SUBTITLE_BASE_IMAGE` when a fixed artifact is
required. The overlay uses Debian 13 (Trixie) by default. For an existing
Debian 12 base, set `LANTERN_SUBTITLE_DEBIAN_RELEASE=bookworm`. The overlay
requires the base and Python runtime to use the same release. Build a VAAPI
base separately if needed so the same base drivers are retained. This overlay
does not add a GPU device or privileges.

Inspect the resolved mounts and environment before explicitly starting your
deployment. Starting is an operator action; the commands above only build and
inspect. The base Compose protections still apply: read-only root, dropped
capabilities, no new privileges, non-root uid, resource limits and loopback
port binding. Only the named data/state/media mounts are writable. Do not use
a remote owner wrapper or mount a host virtual environment into this image.

Lantern still requires its separate administrator review to turn owner
requests on. Select and review each exact file/action/language in the normal
[subtitle-owner flow](subtitle-owner.md). A generated sidecar enters Lantern
through its ordinary library scan. Existing queues and unrelated captions
remain the owner's responsibility.

## Verification scope

The 2026-11-11 amd64 image build passes on frozen 1,129-file Lantern and 95-file
Subtitler inputs. Its Node binary, compiled application, launcher and native
filesystem helper are byte-identical to the base image; user, entrypoint,
healthcheck and command are inherited unchanged. The packaged Python 3.12.16,
CLI, dependencies and tools run as uid 1000 with a read-only root, dropped
capabilities and no network.

All 160 Python checks pass, including the Matroska cleanup check previously
skipped on the host without `mkvmerge`. Three existing cross-repository tests
pass with zero skips using the packaged CLI/Python. A separate probe drives
the actual compiled HTTP launcher through generation, repair, reporting and
exact confirmation replay on generated video. It checks scanner attachment,
retained original inode/bytes, unrelated queue/settings/paid-ledger/caption
rows, media decoding, viewing-state preservation and released claims. Its
unlabelled/no-reference control refuses publication. The example configuration
also refuses requests without creating owner state.

Candidate acquisition, audio reference and word-verifier answers in the
positive flow use local stand-ins. They prove publication and lifetime
integration, not caption quality or speech verification. Earlier harness
quoting and fixture-assumption failures are retained separately. All owned
containers and scratch are removed. Source-level review acceptance remains
separate from these root-run artifact checks; no new independent image review
is claimed.

Evidence: `subtitle-owner-packaged-runtime/selected-results.json` under
`/path/to/reports/`. The exact owner
image id is `sha256:677b43a393090d51ea88d1a60b40e74dce7512a16f64c45eb7afe7daf98095e7`.
Real providers, paid services, speech models, browser/device and existing real
owner-inventory deployment acceptance remain separate. Nothing was enabled or
run against real media.
