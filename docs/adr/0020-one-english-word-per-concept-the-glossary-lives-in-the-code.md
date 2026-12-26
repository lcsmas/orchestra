---
status: accepted
date: 2026-12-26
---

# One English word per concept, and the glossary lives in the code

The glossary named concepts in French with an English gloss, the CLI spoke English, and the code used both (`relance` and `nudge`, `veille` and `hibernate`). We decide: each concept has ONE name, the English one, in the code, the CLI, the app and the docs. The French word stays in the glossary as a translation, for what the human says in conversation; it is never an identifier.

- **The source is `src/shared/glossary.ts`**; `GLOSSARY.md` is generated from it.
- **`scripts/check-glossary.mjs`** (in `check:repo`) fails when the page is stale, when a term's `code` anchor no longer exists, or when a new identifier or file name of `src/` uses a banned word. The names that predate this decision are in `scripts/glossary-debt.json`, which only shrinks.
- **"Orchestrator" is dropped**: it is not a role (roles follow position: LEAD, OPS, worker). It became an option of the **Scratch session** (`delegates`), migrated at store load.
- **Order of the renames**: internal names, then displayed texts, then stored values (`runs.kind = 'vague'`, `kind: 'orchestrator'`, the `boucle-` prefix), each stored value with its migration.

The check proves names and anchors, not that a definition is true.

## Considered options

- **French everywhere** — rejected: the CLI is already English and agents depend on it; only about 550 names in `src/` are French.
- **Two names with a table between them** — rejected: the table is what goes stale.
