// #460 — the host's side of the `down:` block (src/shared/host-down.ts): Slack's health + every account whose check has a problem + the boot keyring decision.
import { store } from './store';
import { slackBotView } from './slack-host';
import { checkAccountNow } from './accounts-admin';
import { keyringSelectionReason } from './secrets';
import { hostDownItems, type DownItem } from '../shared/host-down';

export async function collectHostDown(): Promise<DownItem[]> {
  const accounts: Array<{ label: string; problems: string[] }> = [];
  for (const a of store.accounts) {
    try {
      const r = await checkAccountNow(a);
      if (!r.ok) accounts.push({ label: a.label, problems: r.problems.map((p) => p.message) });
    } catch (e) {
      accounts.push({ label: a.label, problems: [`check failed: ${e instanceof Error ? e.message : String(e)}`] });
    }
  }
  let slack: ReturnType<typeof slackBotView>['health'] | null = null;
  try {
    slack = slackBotView().health;
  } catch {
    /* a bot that never loaded is not « down » */
  }
  return hostDownItems({ keyring: keyringSelectionReason(), slack, accounts });
}
