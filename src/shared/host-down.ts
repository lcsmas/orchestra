// #460 decision 3 — what a host that booted with NOBODY logged in cannot do, and why. The keyring is locked until the first login, so Slack tokens and accounts that
// need a stored secret / `${VAR}` stay down; this is accepted and SHOWN: `orchestra bus-status` prints the `down:` block. Pure; the host feeds it (src/main/host-down.ts).

import type { PasswordStoreReason } from './password-store.ts';

export interface DownItem {
  /** `slack` or `account <label>`. */
  what: string;
  why: string;
}

export interface HostDownInput {
  /** Why the keyring backend was picked at boot (secrets.ts `selectionReason`); null = not decided (CLI / dev). */
  keyring: PasswordStoreReason | null;
  /** The Slack bot's health, or null when the bot is not installed. */
  slack: { state: 'off' } | { state: 'connected' } | { state: 'disconnected'; reason?: string } | null;
  /** One entry per account whose last `accounts check` found problems (label + messages). */
  accounts: Array<{ label: string; problems: string[] }>;
}

/** A keyring that was LOCKED / absent when the host booted (no desktop session yet) — the cause behind every stored-secret failure until the first login. */
export function keyringLockedAtBoot(r: PasswordStoreReason | null): boolean {
  return r === 'locked-service' || r === 'no-service' || r === 'no-session-bus';
}

export const KEYRING_NOTE = 'keyring locked since boot — comes back at the first login';

export function hostDownItems(i: HostDownInput): DownItem[] {
  const locked = keyringLockedAtBoot(i.keyring);
  const items: DownItem[] = [];
  if (i.slack && i.slack.state === 'disconnected') {
    const reason = i.slack.reason?.trim() || 'not connected';
    items.push({ what: 'slack', why: locked ? `${reason} — ${KEYRING_NOTE}` : reason });
  }
  for (const a of i.accounts) {
    if (a.problems.length === 0) continue;
    const why = a.problems.join('; ');
    items.push({ what: `account ${a.label}`, why: locked ? `${why} — ${KEYRING_NOTE}` : why });
  }
  return items;
}

/** The `down:` block of `orchestra bus-status`: ONE line when nothing is down (so « nothing » is not « not checked »), else a header + one line per item. */
export function formatDownLines(items: readonly DownItem[]): string[] {
  if (items.length === 0) return ['down: nothing'];
  return [`down: ${items.length} — ${items.map((x) => x.what).join(', ')}`, ...items.map((x) => `  ${x.what}: ${x.why}`)];
}
