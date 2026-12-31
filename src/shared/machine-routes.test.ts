import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GATE_SPAN, RESULT_KIND, ROUTES, gateId, gateOwner, tagRepo, tagWorkspace } from './machine-routes.ts';
import { HOST_API_METHODS } from './host-api-split.ts';
import { machineProblem, parseRepoKey, repoKey } from './machines.ts';

const ipc = fs.readFileSync(path.join(import.meta.dirname, 'ipc.ts'), 'utf8');
const api = ipc.slice(ipc.indexOf('export interface OrchestraAPI'));
/** The signature of an OrchestraAPI member: its parameters and what it returns. */
function signature(member: string): { params: string[]; returns: string } {
  const m = new RegExp(`^  ${member}: \\(([\\s\\S]*?)\\) =>\\s*([^;]+);`, 'm').exec(api);
  assert.ok(m, `no signature for ${member}`);
  const params = m[1].split(/,(?![^{<(\[]*[}>)\]])/).map((p) => p.trim().split(/[?:]/)[0].trim()).filter(Boolean);
  return { params, returns: m[2] };
}

test('every host method has a route and every route names a host method', () => {
  assert.deepEqual(HOST_API_METHODS.filter((m) => !ROUTES.has(m)), [], 'a new host method: decide which machine answers it');
  assert.deepEqual([...ROUTES.keys()].filter((m) => !HOST_API_METHODS.includes(m)), []);
});

/** Their `id` is not a workspace's. */
const OTHER_IDS = new Set(['stopSlackEcoute', 'settleHumanWait']);

test('a method routed by workspace names a workspace at that argument; a method that takes one is routed by it', () => {
  const ID = new Set(['wsId', 'id', 'workspaceId', 'runId']);
  for (const [method, route] of ROUTES) {
    const { params } = signature(method);
    if (route.kind === 'workspace') assert.ok(ID.has(params[route.arg]), `${method}: argument ${route.arg} is « ${params[route.arg]} »`);
    // `id` too: `archiveWorkspace(id)` routed « local » would act on nothing over there. The exceptions name something that is not a workspace.
    else if (route.kind !== 'active' && ID.has(params[0]) && !OTHER_IDS.has(method)) assert.fail(`${method} takes « ${params[0]} » and is routed « ${route.kind} »`);
    if (route.kind === 'repo') assert.match(params[route.arg] ?? '', /path/i, `${method}: argument ${route.arg} is not a repository`);
    else if (route.kind === 'local' && method !== 'addRepo') assert.ok(!params.some((p) => /repoPath/i.test(p)), `${method} takes a repository and is routed « local »`);
  }
});

test('a routed method that answers with a workspace or a repository has its answer tagged with the machine', () => {
  for (const [method, route] of ROUTES) {
    if (route.kind !== 'workspace' && route.kind !== 'repo' && route.kind !== 'create') continue;
    const { returns } = signature(method);
    const kind = /\bWorkspace\b(?!Account)/.test(returns) ? 'workspace' : /\bRepoEntry\b/.test(returns) ? 'repo' : undefined;
    assert.equal(RESULT_KIND[method], kind, `${method} returns ${returns}`);
  }
});

test('repository keys: a remote one never reads as a local path', () => {
  assert.deepEqual(parseRepoKey(repoKey('vps', '/home/u/repo')), { machine: 'vps', path: '/home/u/repo' });
  assert.equal(parseRepoKey('/home/u/repo'), null);
  assert.equal(parseRepoKey('/home/u/odd:/name'), null);
  assert.equal(parseRepoKey(undefined), null);
});

test('tagging leaves the path on disk alone and keys both repository fields', () => {
  const w = tagWorkspace('vps', { id: 'a', repoPath: '/r', repoAssociation: '/s', worktreePath: '/w' });
  assert.deepEqual(w, { id: 'a', machine: 'vps', repoPath: 'vps:/r', repoAssociation: 'vps:/s', worktreePath: '/w' });
  assert.deepEqual(tagWorkspace('vps', { id: 'a', repoPath: '' }), { id: 'a', repoPath: '', machine: 'vps' });
  assert.deepEqual(tagRepo('vps', { path: '/r', name: 'r' }), { path: 'vps:/r', name: 'r', machine: 'vps' });
});

test('gate ids of two machines never collide and come back', () => {
  assert.deepEqual(gateOwner(7), { slot: 0, id: 7 });
  assert.deepEqual(gateOwner(gateId(2, 7)), { slot: 2, id: 7 });
  assert.ok(gateId(1, 1) >= GATE_SPAN && Number.isSafeInteger(gateId(1000, GATE_SPAN - 1)));
});

test('a machine is refused when its name or destination could be read as something else', () => {
  assert.equal(machineProblem({ name: 'vps', ssh: 'ubuntu@swarm' }), null);
  assert.equal(machineProblem({ name: 'vps', ssh: 'ubuntu@swarm', home: '/home/u/.orchestra' }), null);
  for (const bad of [{ name: 'VPS', ssh: 'h' }, { name: 'a:b', ssh: 'h' }, { name: 'v', ssh: '-oProxyCommand=x' }, { name: 'v', ssh: 'h; rm' }, { name: 'v', ssh: 'h', home: "/a'b" }, { name: 'v', ssh: 'h', home: 'rel' }]) {
    assert.ok(machineProblem(bad), JSON.stringify(bad));
  }
});
