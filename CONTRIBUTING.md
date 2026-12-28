# Contributing to mothlight

Thanks for wanting to help. mothlight is small on purpose, and contributions that keep it small are the most welcome: a clear bug report, a parser fixture, a missing test, a paragraph of docs that finally makes sense.

## Ways to help

- **Report bugs.** Use the bug report form. The exact command, your Node version, your platform and what you saw go a long way.
- **Improve the docs.** README, USAGE, INSIGHTS and FAQ live in this repository. If something was unclear to you, it will be unclear to someone else.
- **Add tests and fixtures.** Parsers are pure functions and easy to test with realistic text. A log format or `ps` output that breaks things makes a great fixture.
- **Write parsers and collectors** for platforms and formats that are not covered well yet.
- **Request features** through the feature request form. Tell us the problem first; the solution is easier to discuss once the problem is clear.

## Ground rules

These are not negotiable while v0.x is being built. They are what makes mothlight worth trusting.

1. **Zero npm dependencies.** `package.json` has no `dependencies`, and there is no `node_modules` to install. Everything runs on the Node.js 22.5 standard library.
2. **No CDN, no external fonts or images.** The page ships only its own bundled HTML, CSS, JS and inline SVG icons. The Content-Security-Policy allows `'self'` and nothing else.
3. **CommonJS in `src/`.** `require` and `module.exports`, relative paths with explicit `.js` extensions. `scripts/build.mjs` is the one ESM file.
4. **Read-only, loopback by default.** Nothing may write to logs or databases, change configuration, restart processes, create files on disk, or open a non-loopback address without a token. No outbound network requests.
5. **Built files are built, never edited.** `mothlight.js` and `src/ui/bundle.js` change only through `npm run build`. Run it, check the diff, commit the result.
6. **Plain language.** In docs, interface text, error messages and commit subjects: short sentences, real numbers, no hype.

## Getting set up

```bash
git clone https://github.com/k1yr5/mothlight.git
cd mothlight
node mothlight.js --demo      # opens http://127.0.0.1:4280
npm test
npm run build
npm run check
```

There is no `npm install` step, because there is nothing to install.

## Where things live

| Path | What it is |
| --- | --- |
| `src/cli.js` | Argument and environment parsing, startup banner, exit codes. |
| `src/server.js` | HTTP and SSE server, sampling loop, snapshot assembly, token gate, security headers. |
| `src/collectors/` | System, network, processes, logs and SQLite collectors. Each takes injectable dependencies so it can be tested. |
| `src/parse/` | Pure parsers: text in, structured data out. Unit-tested without touching the host. |
| `src/insights.js` | The observation rules and their thresholds. |
| `src/demo.js` | The simulated host `kestrel-vps` behind `--demo`. |
| `src/ui/` | Page structure, styles, client code and icon. All bundled into the single file. |
| `scripts/build.mjs` | The single-file build. |
| `tests/` | `node --test` suites. |
| `docs/` | `SPEC.md` (the contract), plus WHY, USAGE, INSIGHTS, FAQ and screenshots. |

[`docs/SPEC.md`](docs/SPEC.md) is the contract: data shapes, the HTTP API, the command-line flags, the page structure and the ownership map. Read it before changing behaviour. If a change alters the contract, update `SPEC.md` in the same pull request; if code and spec disagree, fix both together. Keep a pull request to the files your change needs, and check the ownership map in SPEC §2 before editing a file that belongs to another area.

## Tests

```bash
npm test                 # node --test tests/
node --test tests/logs.test.js   # one suite
```

- Parsers are pure functions. Test them with fixtures in `tests/`, never against the live system.
- Collectors accept injected `platform`, `readFile`, `exec` and similar dependencies so their tests never depend on the machine running them.
- When you fix a bug, add the case that would have caught it first.
- Server and integration suites start the server on port `0`, read the actual port from the result, and always stop it again.

## Building

```bash
npm run build            # node scripts/build.mjs — writes src/ui/bundle.js and mothlight.js
npm run check            # node scripts/build.mjs --check — exits 1 if the built files are stale
```

Run the build after changing anything under `src/`, so `mothlight.js` matches the source. `npm run check` is what CI runs, so a stale bundle will be caught there. Never hand-edit `mothlight.js` or `src/ui/bundle.js`.

## Commits and pull requests

- Use conventional commit subjects: `feat(logs): follow rotated files`, `fix(network): skip loopback in connection totals`, `docs: explain token cookies`, `test: add systemd fixture`, `chore: ...`.
- One topic per pull request. Say what changed and why, and how you checked it.
- UI changes need a screenshot at desktop width, and a note that keyboard focus and reduced motion still behave.
- New behaviour needs tests and a line in the docs where a user would look for it.
- Public text stays plain. No hype, no exclamation marks.

## Reporting bugs and asking for features

Use the issue forms. For a security problem, do not open a public issue; the repository's security policy and GitHub's private vulnerability reporting are the right route.

## Code of conduct

Taking part means agreeing to the [Code of Conduct](CODE_OF_CONDUCT.md). Be decent to each other.

## License

By contributing, you agree that your contributions are licensed under the MIT License (see [LICENSE](LICENSE)).
