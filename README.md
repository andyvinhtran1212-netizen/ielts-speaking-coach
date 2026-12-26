# Aver Learning · IELTS Speaking Coach

IELTS and English practice across Speaking, Writing, Reading, Listening,
Vocabulary, Grammar Wiki, Courses and Mock Tests. The repository retains its
original Speaking Coach name.

- **Production:** [averlearning.com](https://averlearning.com)
- **Staging:** [staging.averlearning.com](https://staging.averlearning.com)
- **Stack:** Next.js 16 App Router + React 19 + TypeScript on Vercel; FastAPI
  on Railway; Supabase PostgreSQL, Auth and Storage.
- **Product map:** [docs/SITE_OVERVIEW.md](docs/SITE_OVERVIEW.md).

## Start here

| Document | Purpose |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Shared working agreement and domain invariants for every agent |
| [CLAUDE.md](CLAUDE.md) | Project navigation and implementation context |
| [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md) | Worktrees, verification, handoff and completion evidence |
| [specs/README.md](specs/README.md) | Active feature intent, change classes and spec lifecycle |
| [docs/STAGING_FIRST_RELEASE_FLOW.md](docs/STAGING_FIRST_RELEASE_FLOW.md) | Staging verification and production promotion |
| [backend/migrations/README.md](backend/migrations/README.md) | Migration numbering, forward policy and ledger |

Historical plans and audits explain earlier decisions. Current instructions,
active specs, code and executable tests govern new work; a historical checklist
does not prove that a release is pending or complete.

## Repository layout

- `frontend/app/` — deployed App Router pages and route groups.
- `frontend/components/`, `frontend/lib/`, `frontend/types/` — shared React UI,
  API/auth boundaries and generated OpenAPI types.
- `frontend/public/` — static assets and remaining compatibility controllers.
  Retired HTML under `frontend/tests/fixtures/legacy-html-retired/` is test
  evidence; root HTML aliases are not deployment sources.
- `backend/main.py`, `backend/routers/`, `backend/services/` — FastAPI entry,
  authenticated domain APIs and business logic.
- `backend/content/`, `backend/migrations/`, `backend/tests/` — content, schema
  changes and backend tests.
- `specs/` — active specifications; `docs/` — runbooks, product map and history.
- `backend/scripts/agent-config/` — versioned project skills and local config templates.
  Install them explicitly to the ignored agent paths; existing files are backed up.

## Where things live

- `scripts/` — repository operations only: `backup/`, `hooks/`, `ci/`,
  `e2e-staging/`.
- `backend/scripts/` — application and content tooling (imports, audits,
  migrations helper, agent config). New product or content scripts go here, not
  in `scripts/`.
- Content with answer keys is moving to a private repo
  (`docs/PRIVATE_CONTENT.md`). What is still here has four homes:
  - `backend/content/<category>/` — Grammar Wiki articles; the directory name is
    the article category.
  - `backend/content/advanced_vocab/` with media under
    `frontend/public/assets/advanced-vocab/` — Advanced Vocabulary.
  - `docs/grammar-quiz-banks/` — import sources for Grammar quiz banks, not
    documentation.
  - `backend/data/` — reference data read by backend services.

## Local setup

Use **Node.js 24+** (`frontend/package.json`). Backend CI uses **Python 3.11**;
Railway builds with **Railpack** from the `backend/` directory only (service
root directory); Python **3.12** is pinned there through the service's
`RAILPACK_PYTHON_VERSION` variable. Anything the backend reads at runtime
(for example `backend/assets/grammar-mindmap/`) must live under `backend/`.
Use either of those Python versions locally. Audio
processing also requires `ffmpeg`; production additionally needs
`default-jre-headless` (LanguageTool) and `fonts-dejavu-core` (PDF export).
`backend/nixpacks.toml` lists those packages for the legacy Nixpacks builder,
but Railpack does not read it — the Railway service configuration must provide
them. Verify in the Railway dashboard, not from this file, before relying on
them. For the same reason the spaCy model `en_core_web_sm` (lemmatizer) is
installed by pip from the wheel pinned in `backend/requirements.txt`, not by the
`spacy download` step in `nixpacks.toml`; the lemmatizer logs a WARNING when it
cannot load, and a staging log line `[lemmatizer] loaded en_core_web_sm` after a
real lookup confirms the model is present.

Configure a development or staging Supabase project and the provider keys
needed for the flow you are exercising. Keep service credentials in ignored
environment files. The browser receives only the Supabase public/anon key.

Backend, from the repository root:

```bash
python3 -m venv backend/venv
source backend/venv/bin/activate
python -m pip install -r backend/requirements.txt
cp backend/.env.example backend/.env
# Edit backend/.env for the intended non-production environment.
cd backend
python -m uvicorn main:app --reload --port 8000
```

`/docs`, `/redoc` and `/openapi.json` return 404 unless `ENABLE_API_DOCS=1`
is set in `backend/.env` (local development only; staging and production
leave it unset). CI builds the schema in process with `app.openapi()`.

Frontend, in a separate terminal from the repository root:

```bash
cd frontend
npm ci
export VERCEL_ENV=development
export AVER_ENVIRONMENT=test
export AVER_API_BASE=http://localhost:8000
export AVER_SUPABASE_URL=https://YOUR-DEV-PROJECT.supabase.co
export AVER_SUPABASE_ANON_KEY=YOUR-DEV-PUBLIC-KEY
unset AVER_RUNTIME_CONFIG_OUT
node tooling/generate-runtime-config.mjs && npm run dev
```

Open `http://localhost:3000`. `VERCEL_ENV=development` enables the generator's
production-origin guard. `AVER_ENVIRONMENT=test` admits the local API origin
in the development CSP. The generator receives shell variables; it does not
load `.env.local` itself. Use the same Supabase project as the backend. `predev`
copies vendor bundles but does not regenerate runtime config. After local use,
restore the committed unconfigured default before committing. The command
reruns the generator with every runtime-config variable unset (macOS/Linux
`env -u`):

```bash
npm --prefix frontend run config:reset
```

Database setup depends on the target's schema and migration ledger. Follow the
[migration guide](backend/migrations/README.md) and use
`backend/scripts/apply_migrations.sh` for forward changes. Do not replay the
numbered directory with a shell loop or baseline an existing database to hide
drift. Migrations are separate from application auto-deploys.

When changing the committed static Tailwind CSS, install its separate locked
toolchain in the current checkout before rebuilding:

```bash
cd frontend
npm run build:css:setup
npm run build:css
```

Dependency directories stay ignored. Do not commit a `node_modules` symlink or
an absolute path to another checkout. CI installs this same isolated toolchain
and checks that the generated CSS matches the committed files.

## Development and verification

1. Inspect the working tree, applicable agent instructions and existing
   implementation before editing. Start normal work from `origin/staging` on a
   scoped topic branch (`codex/<task>`; use `preview/<slug>` only to request a
   Vercel preview).
2. Classify the change using [specs/README.md](specs/README.md). Feature/high-risk
   implementation requires the approved spec on the base branch first.
3. Make a focused patch and run the affected local checks. Commands and test
   boundaries are in [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md).
4. Consolidate review findings before pushing. Open the PR against `staging`.
5. For an authorized production release, verify the merged staging SHA, then
   promote `staging` to `main` and verify production using the release runbook.

Install shared agent files from the repository root:

```bash
python3 backend/scripts/agent-config/install.py
```

The installer saves existing targets under ignored `.agent-config-backups/`
before linking the skills and copying the launcher/frontend guide. Git checkout
and pull do not replace your ignored agent files. Review local differences in
the backup before reusing them.

The installed Next launcher generates runtime config before starting the server.
It defaults to the canonical staging Supabase project and the local backend;
configure that backend for the same project. To use a different development
project, provide both `AVER_SUPABASE_URL` and `AVER_SUPABASE_ANON_KEY` in the
launcher environment. A partial pair is rejected before startup. The launcher
always writes the served runtime file, ignoring AVER_RUNTIME_CONFIG_OUT. Known
production origins are rejected by the generator.

Project skills cover `/new-feature`, `/api-route`, `/db-migrate`, `/review`,
`/ui-review` and `/test`. Shared instructions apply regardless of which agent
executes a task. Personal settings, credentials, generated graphs and local
verification artifacts stay ignored.

Internal project; not currently open-source.

## Documentation navigation

Use the [documentation map](docs/README.md) for current runbooks and historical
context, and the [implementation status ledger](specs/IMPLEMENTATION_STATUS.md)
for outstanding feature acceptance.

### Vocabulary audio

Vocabulary words and English examples use local Kokoro `bf_emma` (British
English), including new admin content. The web console previews stored audio;
its former OpenAI/ElevenLabs generation route returns 409 and queues nothing.
Players show a preparation or retry state instead of changing to browser speech.

With the intended Supabase environment and a local Kokoro/ffmpeg runtime:

```bash
cd backend
python -m scripts.pregen_vocab_audio          # read-only inventory
python -m scripts.pregen_vocab_audio --commit # prepare missing/outdated word + example clips
```

The default batch compares each text's current Kokoro hash, including examples
on rows already marked final. Re-running reuses matching objects; optional
`--regen` rechecks every row. No other Vocabulary engine or voice is accepted.
After stamping rows, `--commit` invalidates Next's `public:vocabulary` cache tag
with the target environment's revalidation config (`--no-invalidate` skips it and
prints the manual command; a failed invalidation is a warning, not a batch
failure). The deployed backend's in-memory index still needs a no-op admin
`PATCH /admin/vocabulary/{id}` or a redeploy; verify the public URLs before acceptance.

Kokoro cache keys and synthesis use the spoken text with paired Markdown emphasis
removed; stored examples keep their display formatting. Prepare and verify audio
before publishing a set. Published sets retain snapshots, so publish a new
revision when adding recordings to a previously published set.
