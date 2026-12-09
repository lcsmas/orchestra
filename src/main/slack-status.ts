// Slack bot (#817): the Settings read — the host's `slackBotView` (#813, contract c5) + the last demande's arrival. Electron-free except
// the home dir lookup, so a test can bind a fake view source.

import path from 'node:path';
import { orchestraHome } from './platform/index.ts';
import { SLACK_VIEW_UNREPORTED, type SlackBotView, type SlackStatus } from '../shared/slack-state.ts';
import { readLastDemandeIn, recordLastDemandeIn } from './slack-last-demande.ts';

export function slackDir(): string {
  return path.join(orchestraHome(), 'slack');
}

let viewSource: (() => SlackBotView) | null = null;

/** Bind the host's `slackBotView` (src/main/slack-host.ts). Unbound ⇒ the status reads « off », never « connected ». */
export function bindSlackBotView(fn: (() => SlackBotView) | null): void {
  viewSource = fn;
}

export function slackStatus(dir: string = slackDir()): SlackStatus {
  let view: SlackBotView;
  try {
    view = viewSource ? viewSource() : SLACK_VIEW_UNREPORTED;
  } catch (e) {
    view = { ...SLACK_VIEW_UNREPORTED, health: { state: 'disconnected', reason: `the Slack host failed: ${e instanceof Error ? e.message : String(e)}` } };
  }
  return { view, lastDemandeAt: readLastDemandeIn(dir) };
}

/** Called by main when a demande slack arrives (an owner event that reaches /slack/start or /slack/send). */
export function recordSlackDemande(at: number = Date.now(), dir: string = slackDir()): void {
  recordLastDemandeIn(dir, at);
}
