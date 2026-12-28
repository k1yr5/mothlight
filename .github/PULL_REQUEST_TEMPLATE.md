## What changed

<!-- One or two sentences. What does this do, and why? If it closes an issue, write "Closes #123". -->

## Type

- [ ] Bug fix (`fix(...)`)
- [ ] New feature (`feat(...)`)
- [ ] Documentation (`docs`)
- [ ] Tests (`test(...)`)
- [ ] Build, packaging or maintenance (`chore(...)`)

## How it was tested

<!-- Commands you ran and what you saw. Paste relevant output if it helps. -->

- [ ] `npm run build` (if `src/ui/*` or anything affecting the bundle changed)
- [ ] `npm test`
- [ ] `npm run check`
- [ ] Tried it by hand: <!-- e.g. node mothlight.js --demo, opened Logs -->

## Platforms checked

- [ ] Linux
- [ ] macOS
- [ ] Windows
- [ ] Not platform-specific

## Checklist

- [ ] Only files relevant to this change are touched.
- [ ] Zero npm dependencies added; Node.js built-ins only.
- [ ] Nothing writes to logs, databases or local files beyond the build outputs that `npm run build` writes.
- [ ] No external fonts, scripts, images or network calls added to the page.
- [ ] Read-only behaviour and localhost-by-default (token gate for non-loopback) are preserved.
- [ ] `docs/SPEC.md` updated if behaviour it describes has changed.
- [ ] Tests added or updated for new behaviour.
- [ ] Commit messages follow the conventional style (`feat(scope): ...`, `fix(scope): ...`, `docs: ...`).
- [ ] I did not hand-edit `mothlight.js` or `src/ui/bundle.js`.
- [ ] I read `CONTRIBUTING.md` and agree to follow the Code of Conduct.
