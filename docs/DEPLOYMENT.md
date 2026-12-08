# Deployment

The game is published as a static site on GitHub Pages by a single GitHub Actions workflow. There
is no server, no database, no API key and no paid service anywhere in the path.

**Live URL:** https://arbabtalha.github.io/arbix-islamabad/

---

## 1. How it is published

`.github/workflows/deploy.yml`, on every push to `main` and on manual dispatch:

1. **Builds the world.** Installs the Python dependencies, downloads the Geofabrik extract and the
   SRTM tiles (both cached between runs), runs `pipeline/process.py`, and writes a world-stats
   table to the run summary. If the data step produces nothing, the run fails — a deploy never
   publishes a half-built city.
2. **Builds the app.** `npm ci`, typecheck, unit tests, then `vite build` with
   `VITE_BASE=/arbix-islamabad/`.
3. **Verifies the artefact.** Checks that `dist/index.html`, `dist/data/manifest.json` and the tile
   directory exist and that the asset base path is the repository subpath. A missing piece fails
   the run rather than shipping a broken page.
4. **Publishes.** `upload-pages-artifact@v3` then `deploy-pages@v4`.

### Permissions

Least privilege, declared at workflow level:

```yaml
permissions:
  contents: read     # read the repository
  pages: write       # publish to Pages
  id-token: write    # OIDC token the Pages deployment requires
```

Nothing else. No repository secret is used, and no third-party credential exists to leak.

### Repository settings this depends on

| Setting | Value |
| --- | --- |
| Default branch | `main` |
| Pages → Source | **GitHub Actions** (preferred) |

This repository's Pages site is currently configured as *Deploy from a branch*, and the deploy
workflow accounts for that instead of assuming it away:

- **If Pages → Source is "GitHub Actions"**, `deploy-pages@v4` publishes the built `app/dist`
  artifact. Nothing else is needed.
- **If it is "Deploy from a branch"**, GitHub publishes the branch folder itself. `deploy-pages`
  still succeeds, so the run goes green while the live site keeps serving whatever the branch
  contains — a silent failure. To make that configuration work, the workflow also mirrors the
  finished build into `docs/site/`. Set **Pages → Source: branch `main`, folder `/docs`** and the
  live site is exactly the build the run produced. The folder starts with a `/docs` path because
  the branch also holds this documentation.

Switching to GitHub Actions is the cleaner arrangement and is what the workflow prefers; the
mirror costs nothing and keeps the branch source honest in the meantime.

> Verified on 8 December 2026: run [48137131700](https://github.com/arbabtalha/arbix-islamabad/actions/runs/48137131700)
> built the world, typechecked, tested, built and deployed. The live site served the build from
> that run — `data/manifest.json` reported `generatedAt` 19:14:02Z with 154 tiles, and the
> content-hashed `assets/index-*.js` from that build.

---

## 2. Local development

```bash
# world data (one-off, or after changing the pipeline)
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python3 scripts/build-world.py

# the game
cd app
npm ci
npm run dev          # http://localhost:5173
```

`npm run dev` serves at `/` while production serves at `/arbix-islamabad/`; `app/vite.config.ts`
reads `VITE_BASE` and defaults to `/` so both work without editing anything.

Other scripts:

```bash
npm run typecheck    # tsc --noEmit
npm run test         # vitest, geometry and data-contract tests
npm run build        # typecheck + production bundle
npm run preview      # serve the production build
```

---

## 3. Reproducing the data

```bash
python3 pipeline/download.py --config config/islamabad.json --source pbf
python3 pipeline/process.py  --config config/islamabad.json
```

Output lands in `app/public/data/`: `manifest.json`, `terrain.json` (22 m play grid),
`context.json` (90 m shell), and `tiles/<i>_<j>.json` for each 950 m tile.

Build records go to `data/manifests/world.json`, which is committed so the numbers behind any
build stay auditable.

The two stages are separable on purpose: `--skip-osm` reuses `data/raw`, and `--skip-dem` reuses
cached elevation. A full cold build is about six minutes on a GitHub runner.

---

## 4. Failure modes, and what happens

| Failure | Behaviour |
| --- | --- |
| Geofabrik or AWS unreachable | The download step fails and the run stops. The previously deployed site keeps serving; nothing is replaced by an empty world. |
| A layer extracts zero features | `download.py` refuses to continue (`refusing to publish an empty layer`). |
| Type error or failing test | The run fails before building the bundle. |
| Missing tile directory or wrong base path | The verify step fails with a specific message; nothing is published. |
| Pages source left on the branch folder | The mirror step keeps `docs/site` equal to the build, so a `/docs` branch source still serves the current city. |
| WebGL2 unavailable in the player's browser | The app shows a readable message with the reason instead of a blank canvas. |
| A tile fails to load at runtime | Logged and skipped; the rest of the world keeps running. |

---

## 5. Verifying a deploy

```bash
curl -sI https://arbabtalha.github.io/arbix-islamabad/                 # 200
curl -s  https://arbabtalha.github.io/arbix-islamabad/data/manifest.json | head -c 200
```

The page sets `#app[data-ready="true"]` once the world is interactive, which is what the headless
smoke check waits for. `window.__cipher` exposes the game object for that check only; it holds no
secrets and changes no behaviour.

### Cache headers

Pages serves the asset bundle from a content-hashed path and the data files from a stable one. A
deploy therefore replaces the JavaScript immediately while the JSON may be served from cache for a
short window. If a data-only change seems not to appear, hard-reload once.

---

## 6. Cost

Zero. Public data, public CI minutes, GitHub Pages on a public repository. There is no billing
account attached to anything in this project.
