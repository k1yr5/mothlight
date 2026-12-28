## What this changes

<!-- One or two sentences: what is different, and why. Link the issue it closes if there is one. -->

## How it was checked

- [ ] `npm test` passes
- [ ] `npm run build` was run after changing files under `src/`, and the rebuilt `src/ui/bundle.js` / `mothlight.js` are included
- [ ] `npm run check` passes
- [ ] Tried by hand with `node mothlight.js --demo` (or describe what you ran instead)

## Screenshots

<!-- For changes visible in the page: before and after at desktop width. Delete this section if it does not apply. -->

## Checklist

- [ ] The change stays focused on one thing.
- [ ] No npm dependencies, no CDN, and no external fonts or images.
- [ ] Read-only and loopback-by-default still hold: nothing writes to logs or databases, no outbound requests, and a non-loopback bind still requires a token.
- [ ] Docs are updated where flags, behaviour or insight thresholds changed (README, USAGE, INSIGHTS, FAQ, CHANGELOG).
- [ ] Interface text and docs are plain, with no hype.
