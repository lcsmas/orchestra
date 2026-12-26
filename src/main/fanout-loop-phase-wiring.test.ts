// #977 — the sidebar row of a no-agent workspace shows the Boucle's phase: the wiring from the journal to the row, pinned by its sources (the rendered row is driven in the built app: the verify skill).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const src = (f: string): string => fs.readFileSync(path.join(root, f), 'utf8');

test('S1 both row renderers of the sidebar carry the phase note, and only for a no-agent workspace', () => {
  const sb = src('src/renderer/components/Sidebar.tsx');
  assert.equal(sb.split('<FanoutLoopPhaseNote w={w} onMerged={onMergedTickets} />').length - 1, 2, 'the pinned-tree rows AND the repo-section rows');
  const c = src('src/renderer/components/FanoutLoopPhase.tsx');
  assert.match(c, /useFanoutLoopPhase\(w\.noAgent === true \? w\.id : null\)/, 'a workspace with no Boucle / a normal agent asks nothing');
  assert.match(c, /if \(!phase\) return null;/, 'no phase = the row is today\'s row');
});

test('S2 the row asks the host for the PHASE of the journal (phaseOnly), through the one pane channel, and shows what it answers', () => {
  const c = src('src/renderer/components/FanoutLoopPhase.tsx');
  assert.match(c, /window\.orchestra\.noAgentPane\(wsId, true\)/);
  assert.match(c, /setPhase\(d\?\.phase \?\? null\)/);
  assert.match(src('src/preload/index.ts'), /noAgentPane: \(id, phaseOnly\) => ipcRenderer\.invoke\('noagent:pane', id, phaseOnly\)/);
  assert.match(src('src/main/api-handlers.ts'), /noAgentPane: async \(id, phaseOnly\) =>[^\n]*\{ phaseOnly: phaseOnly === true \}/);
  assert.match(src('src/main/noagent-pane.ts'), /phase: fanoutLoopPhase\(c\.board, running\)/, 'the phase is the journal board\'s + the live process\'s');
  assert.ok(src('src/renderer/main.tsx').includes("import './fanout-loop-phase.css';"));
});
