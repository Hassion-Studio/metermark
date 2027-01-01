# Run your own Metermark

Metermark has two parts. The **server** is a web app and a Postgres database: the dashboard, the API,
and the step that labels sessions. The **agent** is a small program on each computer where you use
Claude Code, Codex or Cursor; it reports to your server and nowhere else.

There is no Metermark account, plan or license key. You pay only for where the server runs, and for
the model that labels sessions.

## 1. Start the server

You need [Docker](https://docs.docker.com/get-docker/) with Compose 2.24 or newer.

```sh
git clone https://github.com/Hassion-Studio/metermark
cd metermark
cp .env.example .env
```

Open `.env` and fill in two values:

- **`AUTH_SECRET`**: the output of `openssl rand -base64 32`.
- **`OPENROUTER_API_KEY`**: a key from [OpenRouter](https://openrouter.ai/keys). To use Anthropic or a
  model on your own hardware instead, see [Choosing a model](#choosing-a-model).

Then start it:

```sh
docker compose up -d --build
```

The first build takes a few minutes. Database changes are applied each time the server starts.

## 2. Create the first account

Open <http://localhost:3000>. The server asks for your organization's name, your email and a password.
Use the email your AI tools use, so your sessions match your account.

That account owns the organization. Nobody else can sign up: you invite people from
**Dashboard → Team**, and each invitation is a link you can copy and send yourself.

## 3. Connect a computer

On the computer where you use the AI tools, with your server's address:

```sh
curl -fsSL http://localhost:3000/install | sh          # macOS and Linux
```

```powershell
irm http://localhost:3000/install.ps1 | iex            # Windows
```

Setup opens your server's **Settings** page. Create an API key there and paste it into the terminal.
The agent then imports the history already on disk, labels it, and repeats every 15 minutes.

The installer downloads the agent from this project's GitHub releases and checks its SHA-256 checksum.
To run the agent from source instead, install [Bun](https://bun.sh) and use:

```sh
bun install
bun run metermark setup --endpoint http://localhost:3000
```

Keep the checkout where it is afterwards, because the schedule runs it from there.

To see a full dashboard before connecting anything, open `/demo` on your server. It shows invented data.

## Putting it on the internet

By default the server answers only on the computer it runs on. For a team:

1. Point a domain at the server and run a reverse proxy that handles HTTPS. With
   [Caddy](https://caddyserver.com) the whole configuration is:

   ```
   metermark.example.com {
     reverse_proxy 127.0.0.1:3000
   }
   ```

2. Set `APP_BASE_URL=https://metermark.example.com` in `.env`. Invitations, emails and the install
   command are built from it, and sign-in cookies become HTTPS-only.
3. Set `SETUP_TOKEN` to any password **before** the server is reachable. Without it, whoever opens the
   page first becomes the owner. Setup asks for it once.
4. Run `docker compose up -d`.

To accept connections from other machines without a proxy, on a private network, set
`METERMARK_BIND=0.0.0.0` and `APP_BASE_URL=http://<address>:3000`. Passwords and keys then cross that
network unencrypted.

## Choosing a model

Labeling sends a short sample of each session's prompts to a model, once per session.

| `MODEL_BACKEND` | Also set | Notes |
|---|---|---|
| `openrouter` | `OPENROUTER_API_KEY` | the default; `MODEL_NAME` picks any model that supports JSON schema output |
| `anthropic` | `ANTHROPIC_API_KEY` | |
| `openai` | `MODEL_BASE_URL`, `MODEL_NAME`, and `MODEL_API_KEY` if it needs one | any OpenAI-compatible API, such as vLLM, Ollama or LM Studio. With a model on your own hardware, prompt samples never leave your network |
| `mock` | | made-up labels and no model calls, for trying things out |

The first two use Claude Haiku 4.5 unless `MODEL_NAME` says otherwise. From inside Docker, a model
server on the same computer is at `http://host.docker.internal:<port>/v1` on macOS and Windows.

Without a working model everything except labels still works: sessions, tokens and costs appear, and
the agent labels them once a model is available.

### What it costs

- **Labeling**: one model call per session, with at most 40 prompt excerpts of 400 characters each. Your
  first import can cover months of history, so expect the largest bill then.
- **Limits**: the server stops labeling after 20,000 sessions in a month. Change that with
  `CLASSIFY_GLOBAL_MONTHLY_CAP`, or limit each organization with `CLASSIFY_MONTHLY_LIMIT`. A spending
  limit on the provider's key is the strongest protection.
- **Hosting**: any machine with about 1 GB of free memory, or a free tier elsewhere.

## Email (optional)

Nothing requires email. With it, the server sends invitations, weekly recaps and alerts. Set both
`RESEND_API_KEY` (from [Resend](https://resend.com)) and `EMAIL_FROM` (an address on a domain you
verified there). `OPS_ALERT_TO` adds alerts about server errors.

Recaps and reminders also need something to trigger them. Set `CRON_SECRET` to a random value and add
this to the host's crontab, with the same value in both lines:

```
0 13 * * 1  curl -fsS -H "Authorization: Bearer <CRON_SECRET>" http://127.0.0.1:3000/api/cron/weekly-recap
0 15 * * *  curl -fsS -H "Authorization: Bearer <CRON_SECRET>" http://127.0.0.1:3000/api/cron/daily
```

## Looking after it

**Back up** the database. Everything the server knows is in it:

```sh
docker compose exec -T postgres pg_dump -U metermark metermark | gzip > metermark-$(date +%F).sql.gz
```

**Restore** into an empty install, before the server has started for the first time:

```sh
docker compose up -d --wait postgres
gunzip -c metermark-2027-01-01.sql.gz | docker compose exec -T postgres psql -U metermark metermark
docker compose up -d --build
```

**Upgrade**, after a backup:

```sh
git pull
docker compose up -d --build
```

Agents update themselves from GitHub releases.

**Reset a forgotten password.** This also signs that person out everywhere:

```sh
docker compose exec server bun run set-password dana@example.com
```

**Delete an organization** and all its data: `docker compose exec server bun run delete-org <slug>`.

**Check its health** at `/api/health`, which names whatever is missing. `bun run smoke <address>` goes
further and checks the pages and the API. For logs, use `docker compose logs -f server`.

**Remove everything**: run `metermark uninstall` on each computer, then `docker compose down -v` on the
server. The `-v` deletes the database.

## Without Docker

The server is a Next.js app that needs Postgres 15 or newer, [Bun](https://bun.sh) and Node 22:

```sh
bun install
export DATABASE_URL=postgres://… AUTH_SECRET=… APP_BASE_URL=https://metermark.example.com
bun run --cwd site build     # also applies database changes
bun run --cwd site start
```

On **Vercel**, import your fork, set the root directory to `site`, and add the variables from
`.env.example` plus `DATABASE_URL` from any Postgres provider. Builds apply database changes, and the two
scheduled jobs are already declared in `site/vercel.json`; set `CRON_SECRET` to turn them on. Set
`SETUP_TOKEN` too, since the address is public from the first deployment.

## More

- [How the agent works](agent.md), and [every setting it has](../site/content/docs/agent-config.md)
- [Rolling the agent out with Jamf, Intune and similar](../site/content/docs/mdm.md)
- [What leaves each computer](../site/content/docs/security-review.md)
- [API and MCP server](../site/content/docs/api-and-mcp.md)

Your server also publishes the last three at `/docs`.
