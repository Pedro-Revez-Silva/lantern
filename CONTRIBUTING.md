# Contributing to Lantern

Thank you for helping. Bug reports, fixes, documentation and device testing are all welcome.

Lantern is released under the [MIT License](LICENSE), and contributions are accepted under the same terms. By taking part you agree to the [code of conduct](CODE_OF_CONDUCT.md). Report security problems [privately](SECURITY.md).

## Where help is wanted

Two clients need hardware the maintainer does not have:

- **Apple.** The iPhone, iPad and Apple TV clients have never been compiled. If you have a Mac with Xcode, run `clients/apple/scripts/check.sh` and report what happens. [Apple notes](docs/apple.md)
- **Samsung TV.** The client is tested only in a simulated TV. If you have a Tizen 6.5 or newer TV and a Samsung developer certificate, try installing and playing something. [Samsung notes](docs/tizen.md)

Real Android phones and Android TV boxes, AMD GPUs and real IPTV providers are useful too. Say which model and software version you used. Remove playlist addresses and credentials from logs.

## Set up

You need Linux. The server uses Linux file locks and system calls.

| Tool                                | Version            |
| ----------------------------------- | ------------------ |
| Go                                  | 1.26 or newer      |
| Bun                                 | 1.4.4              |
| Node.js                             | 24 or newer        |
| FFmpeg and FFprobe                  | 7.1 to 9.1         |
| C compiler, Python 3 and util-linux | any recent version |

```sh
bun install --frozen-lockfile
sudo install -m 755 "$(bun run --silent media-fs:build)" /usr/local/bin/lantern-media-fs
bun run demo:media
bun run dev
```

Open <http://localhost:4317> and choose **Explore the demo**. `demo:media` downloads two short trailers.

`lantern-media-fs` is a small C helper for file moves and locks. Without it, the server stops with a message about a TV ownership conflict.

To run the Go server without Node:

```sh
bun run build:static
LANTERN_NATIVE_ROUTES=standalone LANTERN_DEMO=true \
  LANTERN_STATIC_CLIENT_DIR="$PWD/dist/static/client" go run ./cmd/lanternd
```

## Run the tests

Run them as a normal user. Some file-removal tests fail as root.

| What                      | Command                                                                 |
| ------------------------- | ----------------------------------------------------------------------- |
| Go                        | `go vet ./... && go test -race -timeout 40m ./...`                      |
| TypeScript types          | `bun run typecheck`                                                     |
| Server and Samsung client | `bun run test`                                                          |
| Web interface             | `bun run test:web`                                                      |
| Android                   | `cd clients/android && ./gradlew :app:testDebugUnitTest :app:lintDebug` |

The full suites are slow because many tests convert real video. While you work, run only what you are changing:

```sh
go test ./internal/frontdoor
node --experimental-strip-types --test tests/demo-mode.test.ts
```

Ubuntu 24.04 ships FFmpeg 6.1, which fails some tests. Use Debian 13 (Trixie) or newer, or a Trixie container.

Format Go with `gofmt`, and the other files you change with `bunx prettier --write <file>`. Some older files are not formatted yet; please leave those alone.

## Take extra care here

A mistake in these areas reaches a child, loses something that cannot be replaced, or stops playback for everyone. Explain the risk in your pull request and add a test that fails without your change.

- **Accounts, profiles and age limits.** Every route that lists or streams media must check the household, the profile, its PIN and its age limit.
- **Database migrations and imports.** A household's viewing history has no other copy. Migrations must be safe to run twice and to interrupt. Name any new SQL migration in `internal/store/migrations/` with a unique 14-digit UTC timestamp prefix (`YYYYMMDDHHMMSS-<slug>.sql`, e.g. `20261222091500-add-index.sql`) rather than a sequential number, and embed it in `internal/store/`; CI and `internal/store` tests reject collisions, sequential names after `005`, and unreferenced files.
- **Removing or cleaning up media.** A wrong path or ownership check deletes someone's files. Removal stays off by default and asks an administrator to review exact files.
- **Live TV, recording and transcoding.** A leaked tuner or FFmpeg process blocks everyone. Test cancelling, failing and shutting down.
- **Anything new that is reachable from outside the home.** Open an issue first.

Go and Node implement the same API and share one database. If you change behaviour in `internal/`, check whether `src/server/` needs the same change, and the other way round. [Architecture](docs/architecture.md) explains how they fit together.

## Send a pull request

- Keep it to one purpose.
- Add tests, and update the page in `docs/` that describes the behaviour.
- Show user-visible changes with before and after screenshots.
- Use invented titles, channels and names in tests and screenshots. Never include real credentials, playlists or household details.
- Fill in the template, including what you did not test.
