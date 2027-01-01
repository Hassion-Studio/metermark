# Security review: the Metermark agent

For security and IT teams evaluating a deployment.

## What it is

A single static binary, `metermark`, that runs as the signed-in user on a schedule, reads the local
history of AI coding tools, sends short prompt samples to your Metermark server for classification,
and uploads per-session labels and numbers to it. You run the server; the project's authors receive
nothing from it or from the agent.

## What leaves the machine

Per session, one row: who (email), when, which tool and model, token counts and estimated cost,
project name, an inferred kind of work, five practice scores, and one label of at most eight words.
Per person per day, one usage row per vendor. That is the whole upload; `metermark sync --dry-run`
prints what the next sync would send, verbatim.

For classification only, up to 40 prompt excerpts of at most 400 characters each are sent over
HTTPS to your server, which passes them to the model provider it is configured with. Your server
holds them in memory and discards them once the label is produced. They are not
written to any log, database or cache by the agent or the server; Metermark's own test suite injects a canary
string into prompts and sweeps logs and the database for it on every change. What the model provider keeps is set by your agreement with it; a model on your own
hardware keeps samples inside your network. `content_mode:
metadata` turns sampling off entirely: sessions are then counted and costed but not labeled.

## What never leaves the machine

Source files, diffs, full transcripts, model responses, file contents, environment variables,
credentials for other services. The agent does not read them. It sends no telemetry: its only
network calls are to your server and, for updates, to GitHub.

## Privileges and footprint

- Runs as the user: no root, no setuid, no kernel extension, no Full Disk Access.
- Reads only the AI tools' own data directories in the user's home, and avoids looking up git
  remotes inside Documents, Desktop and Downloads so that macOS never prompts.
- No inbound network listener. The optional `metermark serve` local API exists for developers and
  is off unless started by hand.
- Outbound: your server, and GitHub for updates.
  `HTTPS_PROXY` and `NO_PROXY` are honoured; a private root certificate is trusted through
  `NODE_EXTRA_CA_CERTS`.
- The local store is a SQLite file in the user's home, readable only by that user, holding the same
  rows that are uploaded and nothing else.

## Identity and authorization

- Fleet installs authenticate with an organization **enrollment key** that can only upload and
  classify; it cannot read anything back (the read API, MCP and key management answer 403). Keys are
  created by owners and admins and revocable instantly; revocation stops every machine at its next
  sync.
- Self-installs authenticate with an API key the person creates in Settings. It acts with their role,
  is stored readable only by them, is sent only to the server it was created on, and stops working when
  they revoke it or leave the organization.
- The dashboard signs people in with an email and password. Passwords are stored as scrypt hashes,
  attempts are rate limited, and changing a password ends every open session. There is no open
  registration: accounts come from invitations. Single sign-on is not built in.
- Who may see person-level data in the dashboard, API and MCP is role-gated server-side: members of
  a company organization see only themselves in person-level views; owners and admins see the
  organization. Cohort benchmarks never name anyone below a minimum group size.
- Person-level reads are audit-logged: whenever an owner, admin or API key opens someone else's
  page, lists or opens their sessions, centres benchmarks on them, asks a question whose answer
  names them, or exports the organization, one row records who, whom, through which channel (API,
  MCP, dashboard) and the request id, never what was returned. Members reading themselves are not
  logged. Owners and admins read the log at `GET /api/v1/audit` and on the People page.

## Supply chain and updates

- Releases are published with SHA-256 checksums for every asset. Some releases also carry a
  Developer ID signature on macOS; `metermark status` shows it. The Windows builds are not code-signed.
- Self-update downloads the asset for its platform, verifies the checksum and size, and on macOS
  the code signature, before replacing the program. Fleets set `update_channel: managed` to disable
  self-update and manage versions themselves.
- The server contacts the model provider you configured, GitHub for the release manifest, and Resend if
  you turn on email. It has no analytics and reports nothing to the project.

## Data lifecycle

Rows stay until you delete them. An individual account deletes itself with `DELETE /api/v1/me`, which
removes its sessions, usage days, keys, quota and audit rows at once. Whoever runs the server deletes an
organization with `bun run delete-org`. `GET /api/v1/export` streams the organization's sessions and
usage days as one JSON document at any time, under the same role rules as every other read.
