// #762 — host side of `orchestra accounts …` / `orchestra repos …`: the socket route `/accountsAdmin` ({op, …}) acts on the RUNNING app's store
// through the same save path as the Accounts dialog (`commitAccounts`), so nothing hand-edits store.json while it runs. The rules are pure
// (shared/accounts-admin.ts); this file only reads the world, applies a plan and pushes the refresh. A secret value never passes through here:
// an env entry is `${VAR}`, the env file is read by `readAccountEnvFile` (owner-only) and only its variable NAMES are ever reported.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { platform } from './platform';
import { requireDesktopClient } from './host-clients';
import { store } from './store';
import { accountApiKeyIds, accountBaseUrlIds, pruneAccountApiKeys } from './secrets';
import { refreshAccountsNow } from './account-usage';
import { syncAfterAccountsSave } from './account-inherit';
import { readAccountEnvFile } from './account-env-file';
import { expandConfigDir, parseCredentials, type Account } from '../shared/accounts';
import {
  checkAccount,
  checkRefusal,
  envRows,
  planAdd,
  planEnvFile,
  planEnvSet,
  planEnvUnset,
  planRemove,
  planRepoAccount,
  planSet,
  adminRefusal,
  resolveAccount,
  scanArgvForSecrets,
  ADMIN_EXIT,
  type CheckResult,
  type PlanOrRefusal,
  type Refusal,
  type UsageSnapshot,
} from '../shared/accounts-admin';

export type AdminReply = { ok: true; [k: string]: unknown } | (Refusal & { exit: number; [k: string]: unknown });

const reject = (r: Refusal, extra: Record<string, unknown> = {}): AdminReply => ({ ...r, exit: ADMIN_EXIT[r.reason], ...extra });

/** The ONE save path of an accounts change — the Accounts dialog (`apiHandlers.setAccounts`) and the CLI both go through it: persist, re-materialize
 *  each account's inheritance (the de-selection signal needs the list from BEFORE the save), refresh the badges, drop a removed account's keystore entries. */
export async function commitAccounts(before: readonly Account[], accounts: Account[]): Promise<Account[]> {
  const saved = await store.setAccounts(accounts);
  void syncAfterAccountsSave(before, saved);
  void refreshAccountsNow();
  await pruneAccountApiKeys(saved.map((a) => a.id)).catch(() => {});
  return saved;
}

function usageOf(accountId: string): UsageSnapshot {
  return {
    pinnedWorkspaces: store.workspaces.filter((w) => !w.archived && w.accountId === accountId).length,
    repos: store.repos.filter((r) => r.accountId === accountId).length,
  };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

async function apply(plan: PlanOrRefusal, before: Account[], extra: Record<string, unknown> = {}): Promise<AdminReply> {
  if (!plan.ok) return reject(plan);
  const saved = await commitAccounts(before, plan.accounts);
  const account = plan.account ? saved.find((a) => a.id === plan.account!.id) : undefined;
  return { ok: true, ...(account ? { account: view(account) } : {}), ...(plan.removed ? { removed: { id: plan.removed.id, label: plan.removed.label } } : {}), notes: plan.notes, ...extra };
}

/** An account as the CLI may print it: ids, paths and env NAMES — never a value, a key or a base URL. */
function view(a: Account, keyIds?: Set<string>): Record<string, unknown> {
  const u = usageOf(a.id);
  return {
    id: a.id,
    label: a.label,
    configDir: a.configDir,
    scratchDefault: a.scratchDefault === true,
    auth: a.auth?.mode ?? 'oauth',
    ...(keyIds ? { storedKey: keyIds.has(a.id) } : {}),
    envNames: Object.keys(a.env ?? {}),
    envFile: a.envFile ?? null,
    inherit: a.inherit ?? null,
    pinnedWorkspaces: u.pinnedWorkspaces,
    repos: u.repos,
  };
}

/** The check of one account: the env file read (owner-only), the keystore presence, the login dir — no model call, no value in the result. */
export async function checkAccountNow(account: Account): Promise<CheckResult> {
  const home = os.homedir();
  const file = account.envFile ? readAccountEnvFile(account.envFile, home) : null;
  const [keyIds, urlIds] = await Promise.all([accountApiKeyIds().catch((): string[] => []), accountBaseUrlIds().catch((): string[] => [])]);
  let loginPresent = false;
  const dir = expandConfigDir(account.configDir, home, process.env);
  if (dir) {
    try { loginPresent = parseCredentials(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8')) !== null; } catch { /* no login */ }
  }
  return checkAccount({
    account,
    home,
    ambient: process.env,
    fileVars: file?.ok ? file.vars : null,
    ...(file && !file.ok ? { envFileProblem: { reason: file.reason, message: file.message } } : {}),
    hasStoredKey: keyIds.includes(account.id),
    hasStoredBaseUrl: urlIds.includes(account.id),
    loginPresent,
  });
}

export async function dispatchAccountsAdmin(msg: Record<string, unknown>): Promise<AdminReply> {
  try {
    const op = str(msg.op);
    // Belt and braces: the CLI refuses these before the socket; a raw caller of the route meets the same rule.
    const argvSecret = scanArgvForSecrets(Object.entries(msg).filter(([k]) => k !== 'op').flatMap(([, v]) => (typeof v === 'string' ? [v] : [])));
    if (argvSecret) return reject(argvSecret);
    // Read → plan → commit with no await in between: two CLI calls cannot interleave a stale list.
    const before = [...store.accounts];

    switch (op) {
      case 'list': {
        const keyIds = new Set(await accountApiKeyIds().catch((): string[] => []));
        return { ok: true, accounts: store.accounts.map((a) => view(a, keyIds)) };
      }
      case 'add': {
        const plan = planAdd(before, {
          id: randomUUID(),
          label: str(msg.label),
          configDir: str(msg.configDir),
          ...(str(msg.inheritFrom) ? { inheritFrom: str(msg.inheritFrom) } : {}),
          scratchDefault: msg.scratchDefault === true,
        });
        return apply(plan, before);
      }
      case 'set': {
        const found = resolveAccount(before, str(msg.account));
        if (!found.ok) return reject(found);
        const plan = planSet(before, str(msg.account), {
          ...(typeof msg.label === 'string' ? { label: msg.label } : {}),
          ...(typeof msg.configDir === 'string' ? { configDir: msg.configDir } : {}),
          ...(typeof msg.scratchDefault === 'boolean' ? { scratchDefault: msg.scratchDefault } : {}),
          ...(typeof msg.inheritFrom === 'string' ? { inheritFrom: msg.inheritFrom } : {}),
          ...(msg.inheritNone === true ? { inheritNone: true } : {}),
        }, usageOf(found.item.id));
        return apply(plan, before);
      }
      case 'remove': {
        const found = resolveAccount(before, str(msg.account));
        if (!found.ok) return reject(found);
        return apply(planRemove(before, str(msg.account), usageOf(found.item.id)), before);
      }
      case 'envSet': {
        // Only `{account, name, fromEnv}` are read: the template is built HERE as `${fromEnv}`, so no caller can put a literal into store.json.
        const found = resolveAccount(before, str(msg.account));
        if (!found.ok) return reject(found);
        return apply(planEnvSet(before, str(msg.account), str(msg.name), str(msg.fromEnv), usageOf(found.item.id)), before);
      }
      case 'envUnset': {
        const found = resolveAccount(before, str(msg.account));
        if (!found.ok) return reject(found);
        return apply(planEnvUnset(before, str(msg.account), str(msg.name), usageOf(found.item.id)), before);
      }
      case 'envFile': {
        const found = resolveAccount(before, str(msg.account));
        if (!found.ok) return reject(found);
        const clear = msg.clear === true;
        const plan = planEnvFile(before, str(msg.account), clear ? null : str(msg.path), usageOf(found.item.id));
        if (!plan.ok) return reject(plan);
        let names: string[] | undefined;
        if (!clear) {
          // Refuse BEFORE anything is stored: a file that is not owner-only, missing, or not NAME=value lines is never recorded.
          const read = readAccountEnvFile(str(msg.path));
          if (!read.ok) return reject(adminRefusal(read.reason, read.message));
          names = Object.keys(read.vars);
        }
        return apply(plan, before, names ? { names } : {});
      }
      case 'envShow': {
        const found = resolveAccount(before, str(msg.account));
        if (!found.ok) return reject(found);
        const a = found.item;
        const file = a.envFile ? readAccountEnvFile(a.envFile) : null;
        return {
          ok: true,
          account: a.id,
          label: a.label,
          envFile: a.envFile ? { path: a.envFile, ok: file?.ok === true, ...(file && !file.ok ? { reason: file.reason } : {}), ...(file?.ok ? { names: Object.keys(file.vars) } : {}) } : null,
          env: envRows(a, os.homedir(), file?.ok ? file.vars : null, process.env),
        };
      }
      case 'check': {
        const found = resolveAccount(before, str(msg.account));
        if (!found.ok) return reject(found);
        const check = await checkAccountNow(found.item);
        const r = checkRefusal(check);
        return r ? reject(r, { check }) : { ok: true, check };
      }
      case 'login': {
        const found = resolveAccount(before, str(msg.account));
        if (!found.ok) return reject(found);
        // The login is interactive (`claude /login` + the account's isolated OAuth window): it runs in the app window, which this asks to open it.
        const noClient = requireDesktopClient();
        if (noClient) return reject(adminRefusal('no-ui', noClient));
        platform.broadcast('accounts:loginRequest', found.item.id);
        return { ok: true, account: found.item.id, label: found.item.label, requested: true, notes: ['the login terminal is open in the app window; finish the sign-in there'] };
      }
      case 'reposList': {
        return {
          ok: true,
          repos: store.repos.map((r) => ({
            path: r.path,
            name: r.name,
            defaultBranch: r.defaultBranch,
            accountId: r.accountId ?? null,
            accountLabel: store.accounts.find((a) => a.id === r.accountId)?.label ?? null,
          })),
        };
      }
      case 'reposSetAccount': {
        const plan = planRepoAccount(before, store.repos, str(msg.repo), msg.default === true ? null : str(msg.account));
        if (!plan.ok) return reject(plan);
        const repo = await store.setRepoAccount(plan.repo.path, plan.accountId);
        void refreshAccountsNow();
        platform.broadcast('repos:update', store.repos);
        return { ok: true, repo: { path: repo.path, name: repo.name, accountId: repo.accountId ?? null, accountLabel: plan.account?.label ?? null }, notes: plan.notes };
      }
      default:
        return reject(adminRefusal('usage', `unknown accounts operation "${op}"`));
    }
  } catch (e) {
    return reject(adminRefusal('failed', e instanceof Error ? e.message : 'accounts operation failed'));
  }
}
