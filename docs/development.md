# Development

You need [Bun](https://bun.sh), Node 22 and Docker (for Postgres).

```sh
bun install
bun run db:up                      # Postgres on localhost:5499
cp .env.example site/.env.local    # then uncomment DATABASE_URL and set MODEL_BACKEND=mock
bun run db:migrate
bun run seed:demo                  # optional: an invented organization; prints an API key
bun run site:dev                   # http://localhost:3000
```

In development `/auth/login` lists the seeded users, so you can be any of them without a password.
Production builds never do this.

The agent, from source, against that server:

```sh
export METERMARK_ENDPOINT=http://localhost:3000 METERMARK_API_KEY=mm_…
bun run metermark coverage         # which tools this computer has
bun run metermark import           # read their history into ~/.metermark/metermark.db
bun run metermark classify         # label, then sync
```

Set `METERMARK_HOME=/tmp/mm-dev` to keep a development agent apart from an installed one.

## Layout

| Path | What it is |
|---|---|
| `src/` | the agent: collectors, local database, sync, schedule. It never imports from `site/` |
| `site/` | the server: Next.js app, API, MCP, sign-in, labeling, database schema |
| `packages/core/` | what they share: the session record, the labeling prompt, the API types |
| `site/content/docs/` | the documentation the server publishes at `/docs` |
| `scripts/` | building and publishing the agent; `smoke` and `upgrade-chain` checks |

## Checks

```sh
bun run typecheck
bun test                           # the agent
bun run --cwd site test            # the server; needs the database
bun run smoke http://localhost:3000
```

`site/tests/privacy.test.ts` sends prompts containing a marker through labeling, then searches the
logs and a full database dump for it. Keep it passing.

## Database changes

Edit `site/db/schema.ts`, run `bun run db:generate`, and commit the migration it writes. Servers apply
pending migrations when they start, so a migration must work on a database with data in it.

## Releasing the agent

Set the version in `package.json`, then push a matching tag such as `v0.2.0`. The release workflow
builds every platform and creates the GitHub release that installers and self-update read.

The workflow's macOS builds are not signed by an identified developer. To sign and notarize, build the
macOS targets on a Mac as described at the top of `scripts/release.ts`.
