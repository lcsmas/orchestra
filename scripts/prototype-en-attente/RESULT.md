# PROTOTYPE result: can a small model tell « En attente » from « terminé »?

100 real turn ends, 2026-12-25; 43 labelled blind by the owner, 5 "don't know", 52 not labelled (48 of them: Haiku, Sonnet and Opus all say "terminé").

| model, effort low | missed | false alerts | cost per message |
|---|---|---|---|
| Haiku 5.5 | 1 (+2 likely, unlabelled) | 1 | $0.0004 |
| Haiku 5.5, longer instruction | 1 (+1 likely) | 2 | $0.0004 |
| Sonnet 5.6 | 0 | 2 | $0.0055 |
| Opus 5.6 | 0 | 0 | $0.0114 |

The longer instruction did not help and was dropped. The messages are private and are not in the repo.

Verdicts (owner, 2026-12-25): Haiku 5.5 by default, model as a setting. « T'attend » section: variant A (list), `pnpm proto:attente`.
