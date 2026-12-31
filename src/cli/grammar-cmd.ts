// #904 — the CLI half of the generated grammar: `orchestra <noun> <verb> [target] [--flags]` → parse (shared/cli-grammar.ts) → POST /call → text or `--json`.
// `orchestra log calls` reads the journal file directly (works with the host down). Failure = non-zero exit + the reason on stderr, with or without --json.
import { isGrammarNoun, parseNounInvocation, renderResult } from '../shared/cli-grammar.ts';
import { filterJournal, formatJournalLine, parseSince } from '../shared/call-journal-format.ts';
import { readJournal } from '../shared/call-journal-file.ts';

export { isGrammarNoun };

export interface GrammarDeps {
  post(route: string, body: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; error?: string }>;
  env: NodeJS.ProcessEnv;
  now(): number;
  /** ORCHESTRA_HOME (where the call journal lives). */
  home: string;
}

export interface GrammarOutcome { exit: number; stdout: string; stderr: string }

export async function runGrammarCommand(noun: string, argv: readonly string[], deps: GrammarDeps): Promise<GrammarOutcome> {
  const parsed = parseNounInvocation(noun, argv);
  if (parsed.kind === 'help') return { exit: 0, stdout: parsed.text.endsWith('\n') ? parsed.text : `${parsed.text}\n`, stderr: '' };
  if (parsed.kind === 'error') return { exit: 2, stdout: '', stderr: `${parsed.error}\n` };

  if (parsed.kind === 'log-calls') {
    let since: number | undefined;
    if (parsed.since !== undefined) {
      const s = parseSince(parsed.since, deps.now());
      if (!s.ok) return { exit: 2, stdout: '', stderr: `orchestra log calls: ${s.error}\n` };
      since = s.at;
    }
    const lines = filterJournal(readJournal(deps.home), { ...(parsed.ws ? { ws: parsed.ws } : {}), ...(since !== undefined ? { since } : {}) });
    return { exit: 0, stdout: parsed.json ? `${JSON.stringify(lines)}\n` : lines.length ? `${lines.map(formatJournalLine).join('\n')}\n` : '(no calls)\n', stderr: '' };
  }

  // The caller rides as {id, key}: the HOST vouches for it per call (ADR 0008). Neither set (a human's shell) = no caller; an id or a key alone is refused by the host.
  const id = deps.env.ORCHESTRA_WS_ID?.trim();
  const key = deps.env.ORCHESTRA_SESSION_KEY?.trim();
  let reply: { ok: boolean; result?: unknown; error?: string };
  try {
    reply = await deps.post('/call', {
      ...(id ? { id } : {}),
      ...(key ? { key } : {}),
      method: parsed.entry.method,
      args: parsed.args,
      ...(parsed.target !== undefined ? { target: parsed.target } : {}),
    });
  } catch (e) {
    return { exit: 1, stdout: '', stderr: `orchestra ${noun} ${parsed.entry.verb}: ${e instanceof Error ? e.message : String(e)}\n` };
  }
  if (!reply.ok) {
    // the command is in THIS CLI's registry, so a host that does not know it is an older Orchestra still running (seen on the real VPS test: `machine add`)
    const older = reply.error?.startsWith(`unknown method "${parsed.entry.method}"`);
    const why = older ? 'the Orchestra that is running is older than this command — relaunch Orchestra (« Relancer » in the app, or `orchestra app relaunch`)' : reply.error ?? 'this Orchestra host does not serve the generated grammar (an older build answers unknown routes with an empty reply) — update the app';
    return { exit: 1, stdout: '', stderr: `orchestra ${noun} ${parsed.entry.verb}: ${why}\n` };
  }
  const value = reply.result === undefined ? null : reply.result;
  return { exit: 0, stdout: parsed.json ? `${JSON.stringify(value)}\n` : `${renderResult(value)}\n`, stderr: '' };
}
