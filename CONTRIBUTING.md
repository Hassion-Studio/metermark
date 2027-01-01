# Contributing

Issues and pull requests are welcome. For anything larger than a fix, open an issue first so we can
agree on the shape.

1. [docs/development.md](docs/development.md) gets you a running server and agent from source.
2. Run `bun run typecheck`, `bun test` and `bun run --cwd site test` before opening a pull request.
3. Two rules are not negotiable, and tests enforce them: prompt text is never stored or logged on the
   server, and the agent never uploads it with session records.

Do not put real session data, prompts or keys in issues, tests or fixtures.
