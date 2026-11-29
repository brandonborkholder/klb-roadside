# Codex development workflow

## Project map

- `index.html` is the Vite entry document; `src/main.ts` owns the single-page UI and its screen transitions.
- UI pages are rendered in `src/main.ts`: splash, onboarding, capture, review, settings, and success. Put page-specific markup and event binding next to that page's `render*` function; shared visual rules live in `src/styles.css`.
- Domain modules in `src/` are deliberately separated: `camera.ts` captures and compresses photos, `location.ts` reads browser location, `geocoding.ts` reverse-geocodes and validates Loudoun County, `auth.ts` signs in to PublicStuff, `submission.ts` sends reports, `storage.ts` persists local state, and `types.ts` defines shared data.
- `src/config.ts` contains public PublicStuff endpoint identifiers. Do not add credentials, contact data, precise locations, photos, or raw network captures to the repository.
- `public/` contains PWA assets: the service worker, offline page, manifest, and icons. `scripts/` contains the production submission-artifact safety check and icon generator.
- Unit tests mirror their source module in `tests/`; reusable sanitized fixtures live in `tests/fixtures/`.

## Development and verification

- Use `npm ci` for a clean install, `npm run dev` for local development, `npm test` for the Vitest suite, and `npm run build` for TypeScript checking, production build, and submission-artifact validation.
- Run tests and applicable linters/checks for every code change. Documentation-only or unrelated changes do not require the test suite.
- Keep test fixtures synthetic or redacted. Never commit credentials, personal contact data, precise locations, photos, or raw browser network captures.

## GitHub Pages

- Production deploys from `master` through `.github/workflows/pages.yml`.
- To publish a test build before merging, run **Publish branch preview** from `master` and enter the branch to build. The run summary links to the reusable preview URL. GitHub Pages may take a few minutes to serve the new build.
- One-time setup: dedicate a separate Pages repository to previews and initialize its `gh-pages` branch. Configure that repository to deploy from the root of `gh-pages`. Use a `klb-roadside` repository under a different GitHub owner so Pages serves it at `https://<preview-owner>.github.io/klb-roadside/`, with its own browser origin.
- In the source repository's Actions settings, set `PREVIEW_REPOSITORY` to the target `owner/repo`. Set `PREVIEW_PAGES_TOKEN` to a fine-grained personal access token with Contents read/write permission for the preview repository only. Treat the target as disposable: each successful publish replaces its tracked site files.
