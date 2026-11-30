// #728 — a member of a fanout run (the Boucle) runs its subagents on the run's model only. PreToolUse hook on the Agent/Task tool: a `tool_input.model` that is not the member's model is DENIED
// (exit 2 + stderr: the agent retries without it) and journaled (`subagent-model-refused`, via `orchestra fanout subagent-model-refused`). Pure bash + grep/sed, no jq. INERT without `.orchestra/subagent-model`.
// Lives in shared/ so the test runs THIS string through bash (like role-guard.ts). Measured on CLI 2.1.332 (docs/evidence/728-subagent-model.md): `CLAUDE_CODE_SUBAGENT_MODEL` does NOT override an explicit `model`;
// `availableModels: [<model>]` DOES (the subagent silently runs on the session model) — the second layer, `subagentAvailableModels`.

/** `.orchestra/subagent-model`: one line, the model the run's members run on (the member's own `model`); an EMPTY line = no pin recorded (any explicit subagent model is refused). Absent ⇒ the guard is inert. */
export const SUBAGENT_MODEL_FILE = 'subagent-model';

/** The tools whose `model` parameter picks the subagent's model (`Task` is the pre-rename name of `Agent`). */
export const SUBAGENT_MODEL_MATCHER = 'Agent|Task';

/** The INSTALLED command. NO `|| true`: it turns the script's exit 2 into 0 and the deny never lands (#446). */
export const HOOK_SUBAGENT_MODEL_CMD = 'f="${ORCHESTRA_WORKTREE:-.}/.orchestra/subagent-model-guard.sh"; [ -f "$f" ] || exit 0; bash "$f"';

/** The `availableModels` setting of a loop member's `settings.local.json` (second layer), or undefined when its model is unknown. */
export const subagentAvailableModels = (model: string | undefined | null): string[] | undefined => (model && model.trim() ? [model.trim()] : undefined);

/** The sentinel's content for a member whose model is `model` (empty line = unpinned). */
export const subagentModelSentinel = (model: string | undefined | null): string => `${(model ?? '').trim()}\n`;

/** What a workspace gets (#728): ONLY a member of a run the loop leads carries the hook, its sentinel and the `availableModels` layer; any other workspace gets none of them (and has them evicted). */
export function subagentModelWiring(loopRun: boolean, model: string | undefined | null): { hook: boolean; sentinel: string | null; availableModels: string[] | undefined } {
  return loopRun ? { hook: true, sentinel: subagentModelSentinel(model), availableModels: subagentAvailableModels(model) } : { hook: false, sentinel: null, availableModels: undefined };
}

export const SUBAGENT_MODEL_GUARD_SCRIPT = `#!/usr/bin/env bash
# Auto-installed by orchestra (#728): a member of a fanout run starts its subagents on the run's model only.
# Denies an Agent/Task call whose tool_input.model is set and is not the model in .orchestra/subagent-model. Inert without that file.
d="\${ORCHESTRA_WORKTREE:-.}/.orchestra"
[ -f "\$d/subagent-model" ] || exit 0
payload="\$(cat | tr '\\n' ' ')"
printf '%s' "\$payload" | grep -q -E '"tool_name"[[:space:]]*:[[:space:]]*"(Agent|Task)"' || exit 0
# a \\"model\\" inside the prompt text is escaped in the JSON (\\"…) and never matches: only the real key does
asked="\$(printf '%s' "\$payload" | grep -o -E '"model"[[:space:]]*:[[:space:]]*"[^"\\\\]*"' | head -1 | sed -E 's/.*"model"[[:space:]]*:[[:space:]]*"([^"]*)"\$/\\1/')"
[ -n "\$asked" ] || exit 0
[ "\$asked" = "inherit" ] && exit 0
allowed="\$(head -n 1 "\$d/subagent-model" | tr -d '[:space:]')"
[ "\$asked" = "\$allowed" ] && exit 0
safe="\$(printf '%s' "\$asked" | tr -cd 'A-Za-z0-9._:[]/-' | cut -c1-80)"
if command -v orchestra >/dev/null 2>&1; then
  if command -v timeout >/dev/null 2>&1; then timeout 8 orchestra fanout subagent-model-refused --asked "\$safe" --allowed "\$allowed" </dev/null >/dev/null 2>&1 || true
  else orchestra fanout subagent-model-refused --asked "\$safe" --allowed "\$allowed" </dev/null >/dev/null 2>&1 || true; fi
fi
if [ -n "\$allowed" ]; then use="the session model (\$allowed)"; else use="the session model"; fi
echo "[orchestra] BLOCKED: this run's agents all run on one model — a subagent started with model \\"\$safe\\" is refused. Call the Agent tool again WITHOUT the model parameter: it runs on \$use." >&2
exit 2
`;
