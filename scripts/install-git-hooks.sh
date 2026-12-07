#!/bin/sh
# #805: point git at the repo's .githooks/ (pre-push: `rigs.mjs paths --check`). Never overrides a hooksPath someone set; a no-op outside a git checkout.
git rev-parse --git-dir >/dev/null 2>&1 || exit 0
cur="$(git config --get core.hooksPath 2>/dev/null)"
[ -z "$cur" ] || { [ "$cur" = ".githooks" ] || echo "install-git-hooks: core.hooksPath is already '$cur' — left alone (add .githooks/pre-push to it by hand)" >&2; exit 0; }
git config core.hooksPath .githooks && echo "install-git-hooks: core.hooksPath=.githooks"
