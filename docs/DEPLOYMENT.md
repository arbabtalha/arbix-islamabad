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
| Pages → Source | **GitHub Actions** |

If the source is switched to "Deploy from a branch", `deploy-pages` still reports success while the
branch folder is what gets served — a green run that ships nothing. The workflow does not trust
that status: after deploying it **fetches the live site** and fails the run if the site is not
serving this build. So a misconfigured source shows up as a red run instead of a stale site.

### Verified

Run [48137131700](https://github.com/arbabtalha/arbix-islamabad/actions/runs/48137131700) and run
[48141229173](https://github.com/arbabtalha/arbix-islamabad/actions/runs/48141229173) both completed
every step — world build, pipeline tests, typecheck, unit tests, app build, artefact verification,
Pages deploy. The live site was fetched after the second one and served the game, its content-hashed
`assets/index-*.js`, `data/manifest.json` and `data/tiles/*.json` — the manifest's `generatedAt` matched that
run's build, so the deployed artefact, not the branch folder, is what is being served.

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
| Pages source left on the branch folder | The post-deploy check fetches the live site and fails the run, so the mismatch is loud instead of silent. |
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
