// #614 (spec #601, ledger #613) — the LIVE GitPort of the Boucle: real git behind an injected runner. Local refs win while nothing is pushed, `origin` takes over once it is ahead (a branch the author pushed and a local copy that never moved).
// Every read fails closed: an unreadable ref is `null` / `false`, a git error that is not "unknown object" throws (the loop ends `could not run`, never a guess).
import type { GitPort } from './fanout-loop-ports.ts';
import { separatorTwin } from './fanout-ticket-branch.ts';
import { comparePatches } from './fanout-own-patch.ts';
import { FanoutStateError, StartCheckIdentityError } from './fanout-state.ts';

export interface ExecResult { code: number; stdout: string; stderr: string }
/** A process behind a seam (argv, never a shell). Production: `execFile`; tests: a fake or the real binary in a temp repo. */
export type Exec = (cmd: string, args: string[], opts?: { cwd?: string }) => Promise<ExecResult>;

export interface LiveGitDeps {
  /** Runs `git` (the first argument is the subcommand). */
  git: (args: string[]) => Promise<ExecResult>;
  remote?: string;
  /** Fetch `origin` before reading a remote ref (default true; a rig with no network turns it off). */
  fetch?: boolean;
}

const SHA = /^[0-9a-f]{40,64}$/;
const SAFE = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
/** The only branches this port creates or deletes: the start check's probe (#607 names it `orchestra-start-check-<run8>`). A real branch is never touched. */
const PROBE = /^orchestra-start-check-[A-Za-z0-9._-]+$/;

export function createLiveGit(deps: LiveGitDeps): GitPort {
  const remote = deps.remote ?? 'origin';
  const out = async (args: string[]): Promise<string | null> => { const r = await deps.git(args); return r.code === 0 ? r.stdout.trim() : null; };
  const verify = async (ref: string): Promise<string | null> => { const o = await out(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return o && SHA.test(o) ? o : null; };
  const isAncestor = async (a: string, b: string): Promise<boolean> => { const r = await deps.git(['merge-base', '--is-ancestor', a, b]); if (r.code === 0) return true; if (r.code === 1) return false; throw new FanoutStateError(`git merge-base --is-ancestor failed (exit ${r.code}): ${r.stderr.trim().slice(0, 200)}`); };
  // #823 — a pass reads the same branch many times (head, tree, isMerged, per step, per ticket): ONE `ls-remote` per pass says where every remote branch is, and a branch is fetched at most once, only when the tracking ref is not already there. Off until `beginPass()` is heard (a caller with no pass keeps the fetch-every-read of #614).
  let scoped = false;
  let heads: Promise<Map<string, string> | null> | null = null;
  let fetched = new Map<string, Promise<void>>();
  const remoteHeads = (): Promise<Map<string, string> | null> => (heads ??= deps.git(['ls-remote', '--heads', remote]).then((r) => (r.code === 0 ? new Map(r.stdout.split('\n').flatMap((l) => { const m = /^([0-9a-f]{40,64})\s+refs\/heads\/(\S+)$/.exec(l.trim()); return m ? [[m[2], m[1]] as [string, string]] : []; })) : null), () => null));
  const forget = (): void => { heads = null; fetched = new Map(); };
  const fetchBranch = async (branch: string): Promise<void> => { await deps.git(['fetch', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]); };
  const refresh = async (branch: string): Promise<void> => { // best effort: a missing remote branch is not an error here (the read that follows says what there is)
    if (deps.fetch === false || !SAFE.test(branch)) return;
    if (!scoped) { await fetchBranch(branch); return; }
    let p = fetched.get(branch);
    if (!p) {
      p = (async () => {
        const known = await remoteHeads();
        if (known) {
          const sha = known.get(branch);
          if (!sha) return; // the remote has no such branch: nothing to fetch
          if (await verify(`refs/remotes/${remote}/${branch}`) === sha) return; // the tracking ref is already there: nothing moved
        }
        await fetchBranch(branch);
      })();
      fetched.set(branch, p);
    }
    await p;
  };

  /** A sha, a local branch or a remote branch → the commit it names. When both a local and a remote branch exist the one that CONTAINS the other wins (the newer); diverged → the remote's (what the forge shows). */
  async function resolve(ref: string): Promise<string | null> {
    if (SHA.test(ref)) return verify(ref);
    if (!SAFE.test(ref)) return null;
    await refresh(ref);
    const local = await verify(`refs/heads/${ref}`);
    const origin = await verify(`refs/remotes/${remote}/${ref}`);
    if (local && origin && local !== origin) return (await isAncestor(origin, local)) ? local : origin;
    return local ?? origin;
  }

  return {
    head: (branch) => resolve(branch),
    async tree(sha) {
      if (!SHA.test(sha) && !SAFE.test(sha)) return null;
      const c = await resolve(sha);
      if (!c) return null;
      const t = await out(['rev-parse', '--verify', '--quiet', `${c}^{tree}`]);
      return t && SHA.test(t) ? t : null;
    },
    async isMerged(branch, base) {
      const a = await resolve(branch);
      const b = await resolve(base);
      if (!a || !b) return false;
      return isAncestor(a, b);
    },
    async emptyBranch(branch, base) {
      if (!PROBE.test(branch)) throw new FanoutStateError(`refusing a probe branch named ${JSON.stringify(branch)} (the start check's probe is orchestra-start-check-<run>)`);
      // the probe is cut from what the REMOTE has of the base (never unpushed local commits), with exactly the base's tree
      await refresh(base);
      const b = (SAFE.test(base) ? await verify(`refs/remotes/${remote}/${base}`) : null) ?? (await resolve(base));
      if (!b) throw new FanoutStateError(`the base ${base} does not resolve here`);
      await refresh(branch);
      const ls = await deps.git(['ls-remote', '--heads', remote, `refs/heads/${branch}`]); // the remote's word, not a stale tracking ref
      const remoteSha = ls.code === 0 ? ls.stdout.trim().split(/\s+/)[0] : '';
      const onRemote = SHA.test(remoteSha);
      const existing = onRemote ? await verify(remoteSha) : null; // an object we cannot read is not adopted
      // a killed start check left its probe: adopt it only while it is STILL empty over the base as it is now; a stale one is replaced
      if (existing && (await out(['rev-parse', `${existing}^{tree}`])) === (await out(['rev-parse', `${b}^{tree}`])) && (await isAncestor(b, existing))) return { head: existing };
      // #667: the clone's own identity (a forge such as Vercel rejects an unknown author) — none configured ⇒ refuse before anything is pushed
      if (!(await out(['config', 'user.email']))) throw new StartCheckIdentityError('no git user.email is configured in this clone: the start check\'s empty commit would carry no verifiable author (set `git config user.email`)');
      const commit = await out(['commit-tree', `${b}^{tree}`, '-p', b, '-m', `orchestra start check (${branch}) — empty`]);
      if (!commit || !SHA.test(commit)) throw new FanoutStateError('git commit-tree produced no commit');
      const push = await deps.git(['push', '--quiet', ...(onRemote ? ['--force'] : []), remote, `${commit}:refs/heads/${branch}`]);
      if (push.code !== 0) throw new FanoutStateError(`git push of the probe branch failed: ${push.stderr.trim().slice(0, 300)}`);
      forget(); // the remote moved by our own push: the cached `ls-remote` is stale
      await refresh(branch);
      return { head: commit };
    },
    async patchCompare(a, b, target) { // #930: the ticket's OWN patch (`git diff -U0 merge-base(target, head)..head`) of each head against the CURRENT target, compared by `comparePatches`; anything git cannot read is null — never « same »
      const [ca, cb, ct] = [await resolve(a), await resolve(b), await resolve(target)];
      if (!ca || !cb || !ct) return null;
      const own = async (head: string): Promise<string | null> => {
        const mb = await out(['merge-base', ct, head]);
        if (!mb || !SHA.test(mb)) return null;
        const r = await deps.git(['diff', '-U0', '--binary', '--no-color', '--no-ext-diff', '--no-renames', mb, head]);
        return r.code === 0 ? r.stdout : null;
      };
      const [pa, pb] = [await own(ca), await own(cb)];
      return pa === null || pb === null ? null : comparePatches(pa, pb);
    },
    async remoteHead(branch) { // #1004: the remote's word — the pass's one ls-remote (fresh when no pass is open), the object fetched so the tree / merge-base reads that follow can see it; unreadable THROWS, absent = not pushed
      if (!SAFE.test(branch)) return null;
      if (!scoped) forget();
      const known = await remoteHeads();
      if (!known) throw new FanoutStateError(`git ls-remote ${remote} failed: the remote head of ${branch} is unknown`);
      const sha = known.get(branch);
      if (!sha) return null;
      await refresh(branch);
      if (!(await verify(sha))) throw new FanoutStateError(`the remote head ${sha.slice(0, 12)} of ${branch} is not readable here after a fetch`);
      return sha;
    },
    async ownPatchEmpty(head, target) { // #1004: the head's tree IS its merge-base's with the target — it holds only the target (a merge of it) over what it was cut from
      const [c, t] = [await resolve(head), await resolve(target)];
      if (!c || !t) return null;
      const mb = await out(['merge-base', t, c]);
      if (!mb || !SHA.test(mb)) return null;
      const [a, b] = [await out(['rev-parse', '--verify', '--quiet', `${mb}^{tree}`]), await out(['rev-parse', '--verify', '--quiet', `${c}^{tree}`])];
      return a && b && SHA.test(a) && SHA.test(b) ? a === b : null;
    },
    beginPass() { scoped = true; forget(); },
    async twin(branch) { // #683: the remote's word (ls-remote), never a stale tracking ref
      const ls = await deps.git(['ls-remote', '--heads', remote]);
      if (ls.code !== 0) return null; // unreadable ⇒ unknown, never "gone"
      const names = ls.stdout.split('\n').map((l) => /\srefs\/heads\/(\S+)$/.exec(l)?.[1]).filter((n): n is string => !!n);
      return separatorTwin(branch, names);
    },
    async deleteBranch(branch) {
      if (!PROBE.test(branch)) throw new FanoutStateError(`refusing to delete a branch named ${JSON.stringify(branch)}: only the start check's probe (orchestra-start-check-<run>) is deleted here`);
      const r = await deps.git(['push', '--quiet', remote, '--delete', branch]);
      if (r.code !== 0 && !/remote ref does not exist/i.test(r.stderr)) throw new FanoutStateError(`git push --delete ${branch} failed: ${r.stderr.trim().slice(0, 300)}`);
      forget();
      await deps.git(['update-ref', '-d', `refs/heads/${branch}`]); // a local copy, when there is one; a missing one is fine
      await deps.git(['update-ref', '-d', `refs/remotes/${remote}/${branch}`]);
    },
  };
}
