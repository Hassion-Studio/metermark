# The agent

What the agent reads on a computer, what it stores, and the extra tools it has when you run it from
source. To install it, see [self-hosting](self-hosting.md); for every setting, see
[agent settings](../site/content/docs/agent-config.md).

Commands below are written as `metermark …`; from a checkout, use `bun run metermark …`. The local
database is `~/.metermark/metermark.db`.

The files in `config/` apply only when the agent runs from a checkout. Copy an example to start:
`config/mapping.example.json` to `config/mapping.json`. They are ignored by git.

## What gets stored

One row per session — the **fixed spine** (who / when / where / what / outcome) plus
**extensible leaves** (project mapping, intent labels, custom fields). See `src/schema.ts`.

| Group | Fields |
|---|---|
| who | user email (from your Claude login), org id, team (from mapping) |
| when | start, end, wall duration, active agent time, human turns, assistant turns |
| where | harness, surface (cli / vscode / sdk), auth mode (oauth / api-key / bedrock…), app version |
| what | per-model tokens (input, output, cache write 5m/1h, cache read), list-price cost, API requests, tool mix, subagent share |
| context | project, repo, branch, working directory, file types edited |
| derived | intent + intent mix, topics, work-relatedness + confidence + basis, an ≤8-word label, practice rubric, classifier confidence + raw reply — **computed from a prompt sample, which is discarded** |
| outcome | commits, pushes, PRs, files edited, lines added/removed |
| custom | namespaced, typed, size-capped fields |

**Never in the session store:** prompt text, responses, tool inputs/outputs, file contents. The
classifier reads the human prompts from the transcript on disk (your machine, your retention), sends
a truncated sample to your server's model with the taxonomy, and keeps only the returned labels. The `label`
field is constrained to ≤ 8 words and instructed never to quote content, names, secrets, or URLs.
Keeping content is a separate, opt-in store on your own computer — see *Audit trace store*.

**Cost basis.** Costs are computed from tokens at each vendor's list price (`src/pricing.ts`; Anthropic
and OpenAI tables verified against their pricing pages on 2026-09-02), including Anthropic's 5-minute
vs 1-hour cache-write split and OpenAI's cached-input rate. On a subscription this is the
*API-equivalent* figure — the comparable number across vendors, and what the usage would cost on
metered plans. Records carry `cost_basis`: `list` (fully priced), `partial` (sampled tokens, e.g.
Cursor), or `unpriced` (no local usage data).

## Collectors

Every tap implements one interface (`src/collectors/types.ts`): `discover()` says what is on the
machine and how deep it sees; `sessions()` parses records; `readPrompts()` re-reads prompts for
classification. The registry in `src/collectors/index.ts` is the coverage map. Adding a tool is
one file.

| Collector | Reads | Depth | Cost basis |
|---|---|---|---|
| `claude-code-local` | `~/.claude*/projects/**.jsonl` incl. subagents | A · content | list |
| `claude-code-otel` | OTLP/HTTP receiver on :4318 | A with `OTEL_LOG_USER_PROMPTS=1`, else B | list (vendor `cost_usd`) |
| `codex-local` | `~/.codex/sessions/**/rollout-*.jsonl` | A · content | list (OpenAI standard tier) |
| `cursor-local` | `…/Cursor/User/globalStorage/state.vscdb` composers + bubbles | A · content | partial: per-message token samples; Cursor bills in requests |
| `cursor-cli-local` | `~/.cursor/projects/*/agent-transcripts/**.jsonl` | B · metadata | unpriced |
| discovery-only | Claude desktop, ChatGPT desktop, Copilot, Windsurf, Gemini CLI | D locally | the vendor admin API is the tap |

- **`claude-code-local`** — walks `~/.claude/projects` plus every `~/.claude-*/projects` (one per
  login) and `$CLAUDE_CONFIG_DIR`, parses each session transcript and its
  `subagents/*.jsonl`, dedups usage per API request (Claude Code writes one row per content block
  with the same `usage`), and derives outcomes from tool results (`gitOperation`, `structuredPatch`).
  Incremental: unchanged files are skipped on re-import; live sessions are re-read as they grow.
  Identity comes from each config directory's current login (transcripts carry no account id), so
  identity is frozen at first import: re-importing after an account swap keeps the login each session was
  first seen under, and `import --reattribute` overwrites it when that is what you want.
- **`codex-local`** — one record per rollout file. Token usage comes from the cumulative
  `token_count` events (cached input is a subset of input; reasoning is inside output), model from
  `turn_context`, prompts from `user_message` events, tools from `function_call` rows. Identity from
  the ID token in `~/.codex/auth.json`, plan included.
- **`cursor-local`** — one record per composer that has messages. Human bubbles are prompts;
  `tokenCount` on agent bubbles is priced at the underlying vendor's list rate where the picker name
  maps to a real model (`claude-4.6-opus-high-thinking` → `claude-opus-4-6`); Cursor-native models
  (`default`, `composer-*`) stay unpriced. Working directory from the workspace index, else from
  the files the conversation touched, lifted to the git root. CLI agent sessions the IDE also stores
  are imported once here.
- **`claude-code-otel`** — an OTLP/HTTP (JSON) receiver for the events and metrics Claude Code
  emits (`api_request`, `user_prompt`, `tool_result`, `lines_of_code.count`, `commit.count`, …).
  Metadata is stored; if `OTEL_LOG_USER_PROMPTS=1` is on, prompts are buffered in memory per
  session, classified once the session goes quiet, and dropped. Local-history import wins when both
  see the same session.

## Automated sessions

A cron or SDK job that drives a coding agent lands in the local history exactly like a person does,
and on any per-person number it swamps the person (one hourly job is ~700 sessions a month). Import
marks each session `automated` with an `automation_basis`, cheapest signal first:

| Basis | Signal |
|---|---|
| `rule:<project>` | a `config/mapping.json` rule with `"automated": true` matched the working directory |
| `entrypoint:<surface>` | the harness said so — Claude Code `-p` / SDK sessions (`sdk-cli`, `sdk-*`) with ≤ 2 prompts; an SDK session with a real back-and-forth is a person behind a custom front end |
| `cadence::<minute> × <n>` | ≥ 6 single-prompt sessions in one project starting at the same minute of the hour on distinct hours |

Their spend still counts — the API takes `?automated=exclude|include|only` (default `exclude`) on
`/api/overview` and `/api/sessions`.
The cadence pass runs over the whole store after every import, so a retired job's
sessions lose the flag once the group falls under the threshold.

## Audit trace store (opt-in)

Auditing a session (prompt, response, turns, what the model saw before it acted) needs the content,
and the content never goes to the server's database. So it lives in a **second database on your own
computer** (`~/.metermark/content.db`, `METERMARK_CONTENT_DB`), never in `sessions`:
nothing on the labels side can leak it, the org tier syncs `sessions` without opening it, and the
transcripts were already on this disk — the store makes them durable past the vendor's retention
window and readable next to the numbers. **Off by default.**

```bash
METERMARK_CONTENT=trace metermark import     # sample · prompts · conversation · trace
```

| Tier | Keeps |
|---|---|
| `labels` (default) | nothing — today's behavior |
| `sample` | the ≤ 9 KB prompt slice the classifier saw (~1 KB gzipped per session) |
| `prompts` | every human prompt |
| `conversation` | + the assistant's text |
| `trace` | + tool calls and tool results — what the model read before it acted |

Tool results are a third of a transcript and where secrets live, so they are handled differently:
**content-addressed** (the same file read thirty times is stored once), **capped** at 64 KB per result
(head kept, marked truncated), and **expired first** (`METERMARK_TRACE_DAYS`, default 30, from when
stored) while prompts and responses keep `METERMARK_CONTENT_DAYS` (default 90, by session start).
Everything written passes a redaction pass for known secret shapes — API keys, AWS/GitHub/Slack/Google
tokens, JWTs, bearer headers, PEM blocks, `*_SECRET=` / `*_PASSWORD=` assignments — before it lands.
Automated sessions are never traced. Sessions whose transcript is gone from disk are still classifiable
from the store (`classify` falls back to it and says so).

`/api/session/:id/trace` serves the
stored turns; `/api/content/status` reports the tier in force.

What this does **not** change: the classifier still sends a prompt sample to your server,
which classifies it in memory and stores nothing (`site/tests/privacy.test.ts` checks that). To keep
samples on your network, point the server at a model you run.

## Org taps (admin pollers)

`poll` is the org tier — vendor admin APIs that see the whole team, not just this machine. They land
in `usage_days` (one row per user per day per source), never in `sessions`; the two overlap for
anyone whose machine also feeds a local tap, so the API and NL query compare them rather than
summing. `metermark poll --fixture` demos the team view with sample data, no keys needed.

| Poller | Needs | Yields |
|---|---|---|
| `cursor-admin` | `CURSOR_ADMIN_KEY` (dashboard → Settings → Admin API) | per-user daily lines/tabs/accepts + per-event model tokens and **billed cents** (`cost_basis: actual`) |
| `claude-code-analytics` | `ANTHROPIC_ADMIN_KEY` (sk-ant-admin…) | per-user daily sessions, LoC, commits/PRs, tool accept/reject, per-model tokens + estimated cost. Excludes Bedrock/Vertex — client OTel is the tap there |

Identity join: `config/identity.json` maps each person's aliases (Cursor login, Claude login, work
address) onto one canonical email, applied by collectors and pollers alike — so `user_email` means
a human across every table. Cursor serves ~30 days of history and Anthropic's blobs move on too:
poll on a schedule or the history is gone.

## Work attribution

"Is this session company business?" used to be a model guess from prompt text, which got it backwards:
`personal` came out whenever nothing in the prompts *said* work, and the model had no idea what the
company's work is. Most of the answer is deterministic and already on the record, so `import` resolves
it first and the model only places what is left. Every verdict carries a `work_basis`:

| Basis | Signal | Confidence |
|---|---|---|
| `correction` | set via `POST /api/correct` | 1 |
| `rule:<project>` | a `config/mapping.json` project rule with `"work": true/false` | 1 |
| `org:<org>` | the working directory's git remote matches `mapping.work.orgs` (worktrees resolve) | 1 |
| `root:<path>` | the working directory matches `mapping.work.roots` | 1 |
| `personal-root:<path>` | the working directory matches `mapping.personal.roots` | 0.9 |
| `domain:<d>` | the login email's domain is in `mapping.work.domains` | 0.7 |
| `model` | none of the above — the classifier decided, with the company context from `taxonomy.json` | model's own |

Values are `work`, `personal`, and `unattributed`. `personal` needs positive evidence; a session nothing
can place is `unattributed`, never `personal` by default. (`mixed` and `unclear` are gone — both meant
"could not place it"; existing rows migrate to `unattributed`.) The pass re-runs over the whole store
after every import, so a new rule reaches old rows and a removed rule hands sessions back to the model.
`/api/overview` returns the breakdown as `work_basis`; each session record carries its own `work_basis`.

`config/taxonomy.json` can have a `company` block — name, description, products, signals — rendered into
the classifier's system prompt so "work" means *this* company's work. The classifier's overall
`confidence` and its verbatim JSON reply (`classifier_raw`, labels only) are now kept on the record for
audit and for diffing labels across taxonomy revisions. `classify` skips automated sessions unless
`--include-automated`.

## Practice rubric

"Who is the most effective user" needs a *why*, not just a rank. Alongside intent, the classifier
scores how each session was worked, 0–1 each, from the same prompt sample it already sees:

| Score | Habit |
|---|---|
| `specified_upfront` | stated the goal, constraints, or acceptance criteria before asking for work |
| `scoped_small` | asked for bounded steps rather than one giant do-everything request |
| `used_tests` | asked for or ran tests / checks as part of the work |
| `verified_result` | checked the outcome — ran it, read the diff, asked for proof — instead of accepting it |
| `iterated_blind` | re-sent the same ask without new information (a flaw: lower is better) |

Stored as `practice_json`; null for sessions with fewer than 3 prompts, which cannot show practice.
Numbers, not content — the labels-only posture holds. `/api/overview` returns the means for the
range as `practice`; each session record carries its scores; `/api/team` averages them per person.

## Classifier

`config/taxonomy.json` holds the intent labels, the company context, the definition of "work-related",
and few-shot examples. Edit it to make it yours; run `classify --all` to relabel (forward-only by
design — reclassification re-reads the transcripts on *your* disk, nothing central).

Corrections (`POST /api/correct`: "this wasn't personal, it was skunkworks") are stored in the local
`corrections` table. The server applies the org's corrections from its own store
(`POST /api/v1/corrections`, which the dashboard posts to); the internal `cli`/`api` backends inject the
local table as few-shot examples.

Backend: `managed`, your server; it picks the model. The
`cli`/`api` backends are `METERMARK_INTERNAL=1` only (`METERMARK_BACKEND`, `METERMARK_CLASSIFIER_MODEL`, default
`claude-haiku-4-5`). The NL query, playbook, and distill have no hosted route and always use the local
backends on your own credentials (`METERMARK_NLQ_MODEL`, default `claude-opus-5`).

## Team view

`/api/team` shows who is getting what done, at what cost, and why, as one row per person across every tap that sees them, keyed by the canonical
email from `config/identity.json`. Two sides, never summed:

- **Local** (from `sessions`, people whose machines feed a tap; automated sessions excluded): spend,
  active time, outcomes (commits + PRs), `$/outcome`, turns per outcome, cache share, premium-model
  share (spend on models with output list price ≥ $20/M), intent mix, practice rubric means, a weekly
  spend sparkline.
- **Org** (from `usage_days`, vendor admin APIs — everyone, but no content path): billed dollars
  (`cost_basis: actual`, Cursor) or vendor estimates, admin-reported sessions/commits/PRs/lines, tool
  accept rate, tab accept rate.

"Effective" is deliberately two axes — volume (outcomes) and efficiency (`$/outcome`, turns/outcome)
— rather than one opaque score; the practice column is the *why*. Sortable by any column; clicking a
row filters the session table to that person. With `poll --fixture` loaded, the fixture people show
the org side only, which is exactly what a person with no local tap looks like.

## Benchmarks: what the best are doing

`/api/benchmarks` is the differential behind "who is best, and why". Sessions are cohorted by intent,
ranked on outcomes per dollar (commits + PRs per $100, ties to fewer turns), and the top quartile is
compared with the rest on everything measurable: `$/outcome`, turns/outcome, premium-model share,
cache share, subagent share, and the five practice scores. A cohort needs 8 sessions or it reads "not
enough". Per person, `?email=` adds their metrics against each cohort's top quartile (ratios on cost
and turns, point deltas on practice) and the sessions where each habit slipped most.

Cohorts come first because kinds of work differ: research sessions have no commits and no tests, so
across all sessions "used tests" would look decisive when it only separates research from coding. Individuals see themselves against their cohort; the team
view shows the team.

## Playbook

`metermark playbook` writes the benchmark differential up as practices people can follow —
markdown in `~/.metermark/playbooks/<date>.md` (+ `latest.md`), served at `/api/playbook`. The model is
given **numbers only**: per cohort, top quartile vs rest on cost, turns, model/cache/subagent share,
and the practice means, plus exemplar sessions' 8-word labels. No prompt text, no names. Every line in the
text traces to a figure in the brief, which is saved beside it (`--dry-run` prints the brief alone).
`--from/--to` scope the period, `--team` names it, `--model` overrides (default: the NL-query model).

## Distill: rules the harness reads on every session

The lever that scales. You do not coach two hundred engineers; you change one file — the repo's
`CLAUDE.md` / `AGENTS.md` / Cursor rules — and every session on that repo inherits the habit.

```bash
metermark distill --intent fix-bug                      # → ~/.metermark/distilled/fix-bug.md
metermark distill --intent fix-bug --apply ~/repo       # writes a marked block into ~/repo/CLAUDE.md
metermark distill --intent fix-bug --dry-run            # shows exactly what would be sent
```

The exemplar sessions of the cohort (top of the class, real outcomes, ≥ 3 prompts) have their human
prompts read **on this machine** — the content store if a tier is on, else the transcript on disk —
sampled, redacted, and sent with the cohort's differential to the model on your credentials. Back
comes a block of 5–10 generic working rules, each tagged with the habit it encodes, and an
opening-prompt skeleton; nothing project-specific, no names, no quoted prompts. `--apply` writes it
under `<!-- metermark:distilled:<intent> -->` markers a later run replaces (`--target agents|cursor`
for the other files). Committing is yours. The loop closes with the numbers that opened it: the
cohort's `$/outcome` and practice means before and after the file landed.
