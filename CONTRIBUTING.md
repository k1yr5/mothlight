# Contributing to mothlight

Thanks for wanting to help. mothlight is small on purpose, and the best contributions keep it that way: a fix that removes code is as welcome as one that adds a view.

## Ground rules

- **Zero runtime dependencies.** `package.json` has no `dependencies` and does not need any. Only Node.js built-ins.
- **Node.js 22.5 or newer**, CommonJS in `src/`, ESM only in `scripts/build.mjs`.
- **One page, nothing external.** No CDN, no external fonts, no remote images, no analytics, no outbound requests.
- **Read-only.** Nothing in `src/` may write to logs or databases, or create files outside the build outputs.
- **No accounts, no cloud, no telemetry.** The page works on `127.0.0.1` with nothing else installed.
- **Plain language.** Commit messages, code comments, docs and UI text describe what the code does. No hype, no vague claims, and keep everything factual and working.
- **Only touch your files.** While the project is in its build phase, `docs/SPEC.md` §2 lists who owns which path. Outside that phase, still avoid drive-by changes to unrelated files.

## Getting set up

```bash
git clone https://github.com/k1yr5/mothlight.git
cd mothlight
node --version        # needs v22.5.0 or newer
npm run build         # bundles src/ into mothlight.js and src/ui/bundle.js
npm test              # node --test tests/
npm run check         # verifies the committed bundle is up to date
```

There is nothing to install. `npm install` is not needed and should not be.

## How the code is laid out

- `src/cli.js` — argument and environment parsing, startup banner, exit codes.
- `src/server.js` — sampling loop, HTTP endpoints, SSE stream, token gate, security headers.
- `src/collectors/*.js` — read-only collectors for system, network, processes, logs and SQLite.
- `src/parse/*.js` — pure parsers (text in, structured data out), unit-tested against fixtures.
- `src/insights.js` — pure rule evaluation for the observations on the Pulse view.
- `src/demo.js` — the simulated host behind `--demo`.
- `src/ui/` — `index.html` (structure), `app.css` (design system), `app.js` (rendering, SSE, routing), `icon.svg`.
- `scripts/build.mjs` — inlines the UI and bundles `src/` into the single-file `mothlight.js`.
- `tests/` — `node --test` suites.

Never hand-edit `mothlight.js` or `src/ui/bundle.js`; both are written by `npm run build`.

`docs/SPEC.md` is the contract: data shapes, API, CLI, DOM ids and visual language. If your change alters behaviour described there, update the spec in the same pull request.

## Making a change

1. Open an issue or start from an existing one if it helps to agree on the shape first. For bugs, the issue form asks for your Node version, platform and the command you ran.
2. Create a branch: `git checkout -b fix/logs-rotation` or `git checkout -b feat/some-view`.
3. Keep the change focused. One bug or one feature per pull request is much easier to review and to revert.
4. Add or update tests under `tests/`. Parsers and collectors accept injected hosts, files and command runners, so most behaviour can be tested without touching the real machine.
5. Run `npm run build` if you touched `src/ui/*` or anything that changes the bundle, then `npm test` and `npm run check`.
6. Commit with a conventional message, for example `fix(network): keep ports with no owner`, `feat(sqlite): report freelist pages`, `docs: explain token mode`.
7. Rebase on the latest `main` (`git pull --rebase origin main`), push your branch and open a pull request. Fill in the template: what changed, why, and how you tested it.

## What reviewers look for

- Correctness on Linux, macOS and Windows, or a clear note about what was not tested.
- Failure handling: a collector that cannot read something reports it in `errors` and keeps going; it never crashes the server.
- Read-only behaviour and the localhost-by-default posture are preserved.
- No new dependencies, no external resources, no writing to disk.
- Tests for new behaviour, and existing tests still passing.
- Plain, warm, specific wording in docs and UI text.
- Accessibility is not an afterthought: real buttons, visible focus rings, landmarks, colour never the only signal.

## Good first contributions

- A parser fixture for a log format or an `ss`/`netstat`/`ps` output you see on your machine.
- A clearer sentence in the docs, an FAQ entry for a question you actually had.
- A test for an edge case: a missing log file, a database with zero tables, a port with no process name.
- Platform details on macOS or Windows where the output is thinner than on Linux.

## Reporting bugs and security issues

- Bugs and feature ideas: use the issue forms in `.github/ISSUE_TEMPLATE/`. Include version (`node mothlight.js --version`), OS, Node version, what you ran and what you saw. Reduce log and database names if they are sensitive.
- Security problems: **do not open a public issue.** Report privately through GitHub Security Advisories as described in [SECURITY.md](SECURITY.md).

## Community

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). Be kind, be specific, assume good faith. Maintainers may edit or decline contributions that do not fit the project's scope or constraints; that is not personal.

## License

By contributing you agree that your contributions are licensed under the MIT License (see [LICENSE](LICENSE)).
