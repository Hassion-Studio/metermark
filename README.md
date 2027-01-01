# Metermark

See what your team's AI coding tools cost and what the work was for, across Claude Code, Codex and
Cursor, on a server you run yourself.

Each tool already keeps a history of its sessions on disk. Metermark's agent reads it, a model of your
choice labels each session (fixing a bug, building a feature, research), and the dashboard shows
spending by person, project, tool and kind of work.

Prompts are not kept. A short sample of each session is sent to your server and the model you chose for
labeling, held in memory, and dropped. The server stores labels and numbers.

Free and open source under the [MIT license](LICENSE). There is no paid version and no hosted service.

## Get started

You need Docker, and an API key for a model (or a model running on your own hardware).

```sh
git clone https://github.com/Hassion-Studio/metermark
cd metermark
cp .env.example .env               # fill in AUTH_SECRET and OPENROUTER_API_KEY
docker compose up -d --build
```

Open <http://localhost:3000>, create the first account, then connect a computer:

```sh
curl -fsSL http://localhost:3000/install | sh
```

**[The self-hosting guide](docs/self-hosting.md)** covers every step, plus domains, other models, email,
backups and upgrades.

## What you get

- **A dashboard** of spending, sessions, people and projects, and of which habits go with cheaper results
- **Your own labels**, such as customer or initiative, defined in plain words or by rules
- **An API and an MCP server**, so Claude Code or Cursor can answer "what did we spend on the billing
  rewrite?"
- **Roles**: members see themselves and team totals, owners and admins see everyone, and each look at
  another person's detail is logged
- **Rollout by package** with Jamf, Kandji, Mosyle or Intune

Costs are each vendor's list price for the tokens used. On a subscription, that is what the usage would
have cost on a metered plan, not what you paid.

## Documentation

| | |
|---|---|
| [Self-hosting](docs/self-hosting.md) | run the server and connect computers |
| [The agent](docs/agent.md) | what it reads, what it stores, and its local tools |
| [Agent settings](site/content/docs/agent-config.md) | every option |
| [Security review](site/content/docs/security-review.md) | what leaves each computer |
| [API and MCP](site/content/docs/api-and-mcp.md) | reading your data from code |
| [Development](docs/development.md) | run it from source; see also [CONTRIBUTING](CONTRIBUTING.md) |

Metermark is maintained in spare time and comes with no support or warranty. Report security problems
[privately](SECURITY.md).
