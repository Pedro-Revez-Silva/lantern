# Third-party notices

Lantern uses the work of many other projects. This page lists its direct dependencies, what it bundles, and the notices they ask for. Lantern itself is released under the [MIT License](LICENSE). Each project's own licence applies to its work.

`go.sum` and `bun.lock` list every indirect dependency. Lantern does not publish binaries, images or apps yet. Anyone who distributes a build must include the full licence texts of everything inside it.

## Go server

| Module                                                                | Version | Licence      | Copyright                    |
| --------------------------------------------------------------------- | ------- | ------------ | ---------------------------- |
| [`github.com/go-jose/go-jose/v4`](https://github.com/go-jose/go-jose) | 4.1.9   | Apache-2.0   | Square Inc. and contributors |
| [`modernc.org/sqlite`](https://gitlab.com/cznic/sqlite)               | 1.62.0  | BSD-3-Clause | The Sqlite Authors           |
| [`golang.org/x/crypto`](https://pkg.go.dev/golang.org/x/crypto)       | 0.58.0  | BSD-3-Clause | The Go Authors               |
| [`golang.org/x/oauth2`](https://pkg.go.dev/golang.org/x/oauth2)       | 0.30.0  | BSD-3-Clause | The Go Authors               |
| [`golang.org/x/sys`](https://pkg.go.dev/golang.org/x/sys)             | 0.49.0  | BSD-3-Clause | The Go Authors               |
| [`golang.org/x/text`](https://pkg.go.dev/golang.org/x/text)           | 0.43.0  | BSD-3-Clause | The Go Authors               |

`modernc.org/sqlite` contains a Go translation of [SQLite](https://www.sqlite.org/copyright.html), which is in the public domain. It and its own dependencies, including [`modernc.org/libc`](https://gitlab.com/cznic/libc), [`modernc.org/memory`](https://gitlab.com/cznic/memory) and [musl libc](https://musl.libc.org/), list further notices in their `LICENSE-3RD-PARTY.md` files. `lanternd` also links `go-humanize` (MIT), `uuid` (BSD-3-Clause), `bigfft` (BSD-3-Clause) and `mathutil` (BSD-3-Clause), and the Go standard library (BSD-3-Clause).

## Web client and Node server

| Package                                                                     | Version      | Licence    | Copyright                           |
| --------------------------------------------------------------------------- | ------------ | ---------- | ----------------------------------- |
| [`react`, `react-dom`](https://github.com/facebook/react)                   | 19.3.1       | MIT        | Meta Platforms, Inc. and affiliates |
| [`@tanstack/react-query`](https://github.com/TanStack/query)                | 5.104.5      | MIT        | Tanner Linsley                      |
| [`@tanstack/react-router`](https://github.com/TanStack/router)              | 1.170.46     | MIT        | Tanner Linsley                      |
| [`@tanstack/react-start`](https://github.com/TanStack/router)               | 1.169.4      | MIT        | Tanner Linsley                      |
| [`@ui-sdk/core`, `@ui-sdk/react`](https://github.com/vercel-labs/ui)        | 0.1.0-beta.1 | Apache-2.0 | Vercel, Inc.                        |
| [`hls.js`](https://github.com/video-dev/hls.js)                             | 1.7.3        | Apache-2.0 | Dailymotion                         |
| [`lucide-react`](https://github.com/lucide-icons/lucide)                    | 1.61.0       | ISC        | Lucide Icons and contributors       |
| [`zod`](https://github.com/colinhacks/zod)                                  | 4.6.7        | MIT        | Colin McDonnell                     |
| [`fast-xml-parser`](https://github.com/NaturalIntelligence/fast-xml-parser) | 5.12.1       | MIT        | Amit Kumar Gupta                    |
| [`oauth4webapi`](https://github.com/panva/oauth4webapi)                     | 3.8.8        | MIT        | Filip Skokan                        |
| [`@hono/node-server`](https://github.com/honojs/node-server)                | 2.1.5        | MIT        | Yusuke Wada and Hono contributors   |

Parts of `hls.js` derive from the HLS library for video.js, © 2013-2015 Brightcove, under Apache-2.0. Some Lucide icons derive from [Feather](https://github.com/feathericons/feather), © Cole Bemis, under MIT.

Build and test tools, including Vite (MIT), TypeScript (Apache-2.0), Prettier (MIT), happy-dom (MIT) and Lightning CSS (MPL-2.0), are not part of a built client.

## Android client

| Library                                                                                                                                 | Version | Licence    |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------- | ---------- |
| [AndroidX Media3](https://github.com/androidx/media) (ExoPlayer, HLS, UI, OkHttp data source)                                           | 1.11.1  | Apache-2.0 |
| [OkHttp](https://github.com/square/okhttp)                                                                                              | 4.12.0  | Apache-2.0 |
| [kotlinx.coroutines](https://github.com/Kotlin/kotlinx.coroutines)                                                                      | 1.10.2  | Apache-2.0 |
| [Jetpack Compose](https://developer.android.com/jetpack/androidx/releases/compose) (runtime, UI, foundation, animation; BOM 2026.09.00) | 1.12.1  | Apache-2.0 |
| [Compose Material 3](https://developer.android.com/jetpack/androidx/releases/compose-material3)                                         | 1.4.0   | Apache-2.0 |
| [AndroidX Activity Compose](https://developer.android.com/jetpack/androidx/releases/activity)                                           | 1.13.0  | Apache-2.0 |
| [AndroidX ProfileInstaller](https://developer.android.com/jetpack/androidx/releases/profileinstaller)                                   | 1.4.1   | Apache-2.0 |
| [Coil](https://github.com/coil-kt/coil) (`coil-compose`, no network artifact)                                                           | 3.6.3   | Apache-2.0 |
| [Accompanist Drawable Painter](https://github.com/google/accompanist), used by Coil                                                     | 0.37.3  | Apache-2.0 |
| [Okio](https://github.com/square/okio)                                                                                                  | 3.18.1  | Apache-2.0 |
| [Kotlin standard library](https://github.com/JetBrains/kotlin)                                                                          | 2.4.20  | Apache-2.0 |
| [Lucide](https://github.com/lucide-icons/lucide) icon outlines, copied as path data                                                     | 1.61.0  | ISC        |

Compose, Media3 and Coil bring in further AndroidX, Guava, kotlinx.serialization and JetBrains Compose runtime libraries, all under Apache-2.0. R8 removes unused code from release builds. The Android client bundles DM Sans and Manrope with their licence texts under `clients/android/app/src/main/assets/licenses/`.

The Gradle wrapper in `clients/android` is © the original authors, under Apache-2.0. JUnit, `org.json` and MockWebServer are used only in tests. The Samsung and Apple clients bundle no third-party libraries. The Samsung client loads Samsung's own player interface from the TV.

## Fonts

Both fonts use the [SIL Open Font License 1.1](https://openfontlicense.org/). Their full texts are included.

| Font    | Copyright                        | Licence text                                      |
| ------- | -------------------------------- | ------------------------------------------------- |
| DM Sans | 2014 The DM Sans Project Authors | [`DM-Sans-OFL.txt`](public/fonts/DM-Sans-OFL.txt) |
| Manrope | 2018 The Manrope Project Authors | [`Manrope-OFL.txt`](public/fonts/Manrope-OFL.txt) |

## Artwork

The demo includes resized and cropped posters and stills from Blender's open movies, under Creative Commons Attribution 3.0 or 4.0. [Third-party credits](docs/attribution.md) lists the creator, source and licence of each image.

## TMDB

This product uses the TMDB API but is not endorsed or certified by TMDB. The TMDB logo in `public/art/tmdb.svg` belongs to TMDB and is used under its [attribution rules](https://www.themoviedb.org/about/logos-attribution).

## Container images

Building the `Dockerfile` installs software from Debian and Docker Hub, under its own licences. It is not part of this repository.

- **[FFmpeg](https://ffmpeg.org/legal.html).** Lantern runs `ffmpeg` and `ffprobe` as separate programs and does not link to them. Debian builds them with GPL components, so those binaries are covered by the **GNU GPL, version 2 or later**. If you publish an image, you must also offer the matching source code. Debian provides it at [sources.debian.org](https://sources.debian.org/src/ffmpeg/).
- **Node.js and Bun** (MIT and others), **tini** (MIT), **util-linux** (GPL-2.0 and others) and the rest of Debian. Licences are in `/usr/share/doc/*/copyright` inside the image.
- **Intel media driver.** Installed only if you ask for hardware encoding. The `non-free` version includes parts without source code. Check its terms before publishing an image that contains it.

## Trademarks

Lantern is not affiliated with or endorsed by Jellyfin, Seerr, TMDB, Samsung, Apple, Google, Blender or Lantern VPN. Their names and logos belong to their owners.
