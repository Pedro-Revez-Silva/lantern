# Third-party credits

Lantern's demo uses artwork and trailers from Blender's open movies. The films belong to their creators. Nothing here relicenses them. Software licences are in [third-party notices](../THIRD_PARTY_NOTICES.md).

## Blender Open Movie artwork

The images in `public/art/` are posters and stills from these films. Lantern **resized, cropped and recompressed** each one for the interface; no other changes were made. The creators do not endorse Lantern.

| File                      | Credit                                                                                                                                                   | Licence                                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sintel.jpg`              | © Blender Foundation, [durian.blender.org](https://durian.blender.org/). [Source](https://commons.wikimedia.org/wiki/File:Sintel_poster.jpg)             | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)                                                                                          |
| `sintel-backdrop.jpg`     | © Blender Foundation, [durian.blender.org](https://durian.blender.org/). A frame from the [Sintel trailer](https://download.blender.org/durian/trailer/) | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)                                                                                          |
| `big-buck-bunny.jpg`      | © Blender Foundation, [bigbuckbunny.org](https://peach.blender.org/). [Source](https://commons.wikimedia.org/wiki/File:Big_buck_bunny_poster_big.jpg)    | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)                                                                                          |
| `spring.jpg`              | Francesco Siddi, Blender Animation Studio. [Source](https://commons.wikimedia.org/wiki/File:Spring2019PillarPosterBlender.jpg)                           | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)                                                                                          |
| `cosmos-laundromat.jpg`   | Andy Goralczyk and the Blender Foundation, CC-BY 2015. [Source](https://commons.wikimedia.org/wiki/File:CosmosLaundromatPoster.jpg)                      | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)                                                                                          |
| `caminandes-llamigos.jpg` | Blender Institute. [Source](https://video.blender.org/w/23f3ef79-15dc-44c5-aa45-cf92e78a4509)                                                            | Creative Commons Attribution; the source gives no version ([CC BY](https://creativecommons.org/licenses/by/4.0/))                                  |
| `tears-of-steel.jpg`      | Blender Foundation. [Source](https://video.blender.org/w/8533ea43-4271-4a57-9694-e9d0b35e1aa1)                                                           | **To be confirmed.** The film is [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/), but the source lists no licence for this preview image |
| `charge.jpg`              | Blender Studio. [Source](https://video.blender.org/w/04da454b-9893-4184-98f3-248d00625efe)                                                               | **To be confirmed.** The source lists no licence                                                                                                   |
| `wing-it.jpg`             | Blender Studio. [Source](https://video.blender.org/w/bd0084a5-1d26-4816-ab5e-1bad9e2fb990)                                                               | **To be confirmed.** The source lists no licence                                                                                                   |

The rights for the three images marked "to be confirmed" need checking with Blender Studio. Replace or remove any that cannot be confirmed.

## Trailers

`bun run demo:media` downloads two official trailers. They are not part of this repository.

- **Sintel** (2010), directed by Colin Levy. © Blender Foundation, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). [Download directory](https://download.blender.org/durian/trailer/).
- **Big Buck Bunny** (2008), directed by Sacha Goedegebure. © Blender Foundation, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). [Download directory](https://download.blender.org/peach/trailer/). Remuxed into MP4 without re-encoding.

"Blender Film Club" is a demo collection of those two trailers, not a Blender production. The demo captions are sample text written for Lantern, not official translations.

## Fonts and icons

DM Sans and Manrope come from [Google Fonts](https://github.com/google/fonts) under the SIL Open Font License 1.1, in [`DM-Sans-OFL.txt`](../public/fonts/DM-Sans-OFL.txt) and [`Manrope-OFL.txt`](../public/fonts/Manrope-OFL.txt). Interface icons come from [Lucide](https://lucide.dev/) under the ISC licence.

## TMDB

Optional film and series metadata and artwork come from [TMDB](https://www.themoviedb.org/).

> This product uses the TMDB API but is not endorsed or certified by TMDB.

TMDB's [attribution rules](https://www.themoviedb.org/about/logos-attribution) and [API terms](https://www.themoviedb.org/api-terms-of-use) require that notice and one of its approved logos wherever an application uses its data. If you change or redistribute Lantern:

- Keep the notice and the unmodified logo at `public/art/tmdb.svg`. The web client shows both in Discover. The Android, Samsung and Apple clients do not show them yet.
- Make the TMDB logo less prominent than your own name, and do not imply that TMDB endorses you.
- Use your own API token. Check TMDB's terms before any commercial use.
