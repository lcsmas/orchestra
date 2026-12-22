#!/usr/bin/env node
// First step of `pretest`: refuses the full suite in an agent session, where the PR's CI is the suite gate.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REFUSAL = `Full suite refused in an agent session: the PR's CI runs it.
Run only the tests you touched: node --test --experimental-strip-types <files>
then open the PR. Override (e.g. GitHub Actions is down): FULL_SUITE=1 pnpm run test`;

export function refusesFullSuite(env) {
  return Boolean(env.ORCHESTRA_WS_ID) && !env.GITHUB_ACTIONS && !env.CI && env.FULL_SUITE !== '1';
}

// realpath: a checkout reached through a symlink must not turn the guard into a silent no-op.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && refusesFullSuite(process.env)) {
  console.error(REFUSAL);
  process.exit(1);
}
