/* global Bun */
// Bun preload for web component tests: Vite's `?url` asset imports become an
// empty URL string. Run with:
//   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/media-versions-web.test.tsx
Bun.plugin({
  name: 'vite-url-imports',
  setup(build) {
    build.onResolve({ filter: /\?url$/ }, (args) => ({ path: args.path, namespace: 'vite-url' }))
    build.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({
      contents: 'export default ""',
      loader: 'js',
    }))
  },
})
