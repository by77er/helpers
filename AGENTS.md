# helpers

Apps built on [nest](https://github.com/by77er/nest)'s public client interface. Each app's README says how it's built and run.

## Docs

- **Diagrams are SVG files, never ASCII art,** in docs and READMEs alike (the owner's rule, 2026-11-27). Keep each one next to the doc that uses it (`<app>/docs/*.svg`), give it a `<title>`, a `<desc>` and the image's alt text saying what it shows, and make it legible in light and dark (`prefers-color-scheme` inside the SVG).
- **No arrow crosses a box, and no label sits on one.** Mark boxes `class="box"`, arrows `class="a"` and arrow labels `class="l"`, and run `python3 -I scripts/check-diagrams.py` (CI's `docs` workflow runs it). Render the SVG in both schemes and look at it before committing.
