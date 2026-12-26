// « T'attend » (#1135) — THE judging call: every turn end goes through `judgeTurnEnd`, a headless `claude -p` on the agent's own account, no tools, no
// user settings, no session kept. A failure is one log line; a verdict the workspace has moved past is dropped.

import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { log } from './logger';
import { orchestraHome } from './platform';
import { store } from './store';
import { applyAccountEnv } from './agent-sdk';
import { resolveClaudeBinary } from './claude-binary';
import { childEnv } from '../shared/child-env.ts';
import { launcherOf } from '../shared/worker-release.ts';
import { JUDGE_CONCURRENCY, JUDGE_TIMEOUT_MS, buildJudgeInput, judgeArgs, parseJudgeOutput, type JudgeVerdict } from '../shared/wait-judge.ts';
import type { Workspace } from '../shared/types';
import { noteVerdict, recordJudgeCall } from './wait-figures';
import { getWaitJudgeModel } from './wait-judge-model-setting';

export interface TurnToJudge {
  workspaceId: string;
  humanMessage: string;
  agentMessage: string;
  /** What the agent wrote before and no verdict was applied to (a newer turn the human did not start overtook it). */
  earlierMessage?: string;
  /** The line of the wait already open (a turn the human did not start). */
  openLine?: string;
}

export type JudgeOutcome = JudgeVerdict | { failure: string } | null;


/** May this workspace's turns be judged NOW: judging on, a live local agent with no live parent, not excluded. */
export function judgeable(workspaceId: string): Workspace | undefined {
  if (!store.getWaitJudgeEnabled()) return undefined;
  const ws = store.getWorkspace(workspaceId);
  if (!ws || ws.archived || ws.judgingExcluded || ws.noAgent || ws.host) return undefined;
  return launcherOf(ws, (id) => store.getWorkspace(id)) ? undefined : ws;
}

/** Bumped when the human writes or a newer turn starts: a verdict asked for before is about a past state. */
const epochs = new Map<string, number>();
export function supersedeJudgements(workspaceId: string): void {
  epochs.set(workspaceId, (epochs.get(workspaceId) ?? 0) + 1);
}

let running = 0;
const queue: Array<() => void> = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= JUDGE_CONCURRENCY) await new Promise<void>((resolve) => queue.push(resolve));
  else running++;
  try {
    return await fn();
  } finally {
    const next = queue.shift();
    if (next) next();
    else running--;
  }
}

async function callModel(ws: Workspace, input: string, model: string): Promise<JudgeVerdict> {
  const env = childEnv();
  for (const k of Object.keys(env)) if (k.startsWith('ORCHESTRA_') || k === 'CLAUDECODE' || k === 'CLAUDE_CONFIG_DIR') delete env[k];
  const { withheld } = await applyAccountEnv(env, ws);
  if (withheld) throw new Error(`the account's API key is withheld (${withheld})`);
  const bin = resolveClaudeBinary(env);
  if (!bin) throw new Error('no claude binary on PATH');
  const cwd = path.join(orchestraHome(), 'wait-judge'); // never the worktree: nothing of the repo is loaded
  await mkdir(cwd, { recursive: true });
  return await new Promise<JudgeVerdict>((resolve, reject) => {
    const child = spawn(bin, judgeArgs(model), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let done = false;
    const kill = (): void => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const end = (err: Error | null, value?: JudgeVerdict): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value!);
    };
    const limit = Number(process.env.ORCHESTRA_WAIT_JUDGE_TIMEOUT_MS) || JUDGE_TIMEOUT_MS; // the env override is for the rig's time-out arm
    const timer = setTimeout(() => {
      kill();
      end(new Error(`timed out after ${limit / 1000}s`));
    }, limit);
    child.stdout.on('data', (d) => {
      if (stdout.length < 1_000_000) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 4_000) stderr += d;
    });
    child.stdin.on('error', () => {});
    child.on('error', (e) => end(e));
    child.on('close', (code) => {
      try {
        if (code !== 0) throw new Error(`claude exited ${code}: ${(stderr || stdout).slice(0, 300)}`);
        end(null, parseJudgeOutput(stdout));
      } catch (e) {
        end(e instanceof Error ? e : new Error(String(e)));
      }
    });
    child.stdin.end(input);
  });
}

/** One model call for a turn end. null = not judged (off, excluded, live parent) or dropped (the workspace moved on). */
export async function judgeTurnEnd(turn: TurnToJudge): Promise<JudgeOutcome> {
  const epoch = epochs.get(turn.workspaceId) ?? 0;
  const current = (): Workspace | undefined => ((epochs.get(turn.workspaceId) ?? 0) === epoch ? judgeable(turn.workspaceId) : undefined);
  return await slot(async () => {
    const ws = current(); // checked when the call starts, not when it was queued
    if (!ws) return null;
    const model = getWaitJudgeModel(); // #1137: the human's choice, read at each call
    const turnAt = ws.lastTurnEndAt;
    try {
      const verdict = await callModel(ws, buildJudgeInput(turn), model);
      recordJudgeCall(model, verdict);
      if (!current()) return null;
      noteVerdict(ws.id, turnAt, model, verdict.verdict === 'attend');
      return verdict;
    } catch (e) {
      recordJudgeCall(model, null);
      const failure = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ');
      log.warn(`wait-judge: turn end of ${ws.branch} (${ws.id}) not judged: ${failure}`);
      return { failure };
    }
  });
}
