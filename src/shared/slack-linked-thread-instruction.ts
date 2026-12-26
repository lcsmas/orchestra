// #850 — the session notice of a fil lié workspace (a workspace a Slack demande started): the rule about `orchestra slack reply`, re-injected at every
// SessionStart (startup / resume / clear / after a compaction) so it survives a long session. Pure: workspaces.ts wraps it in the hook script.

/** The env var of the session's CLI: set at ITS start for a fil lié workspace only (frozen with the CLI, like Bloc HTML's). */
export const SLACK_LINKED_THREAD_ENV = 'ORCHESTRA_SLACK_FIL_LIE';

/** The ONE rule, owner-approved verbatim (2026-12-10): the second paragraph of every demande prompt (`buildSlackRequestPrompt`) and the SessionStart notice. */
export const REPLY_COMMAND_NOTE =
  '**How Slack sees you:** your answer to this request is posted in the thread automatically. After that, nothing you write reaches Slack unless you run `orchestra slack reply "<text>"`. ' +
  'Run it when work you delegated is finished (the result, in a few lines) or when you need the owner to decide something — never for progress updates. ' +
  'What the owner tells you inside Orchestra stays private unless the owner asks you to post something in the thread — then post it with `orchestra slack reply`. ' +
  'Fix a typo with `orchestra slack edit <ts> "<text>"` (ts: what reply printed), not a 2nd reply.';

export const SLACK_LINKED_THREAD_INSTRUCTION = `[orchestra] ${REPLY_COMMAND_NOTE}`;

/** The SessionStart hook script: prints the notice only when the session's CLI carries ${SLACK_LINKED_THREAD_ENV}=1 — never for another workspace. */
export function slackLinkedThreadInstructionScript(): string {
  return `#!/usr/bin/env bash
# Auto-installed by orchestra (#850). Tells a Slack-started workspace that \`orchestra slack reply\` exists, only when ${SLACK_LINKED_THREAD_ENV}=1 was set at its start.
[ "\${${SLACK_LINKED_THREAD_ENV}:-}" = "1" ] || exit 0
cat <<'ORCHESTRA_SLACK_FIL_LIE_EOF'
${SLACK_LINKED_THREAD_INSTRUCTION}
ORCHESTRA_SLACK_FIL_LIE_EOF
exit 0
`;
}
