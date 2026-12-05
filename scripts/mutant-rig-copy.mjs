// Shared by the mutant rigs that run node tests on a COPY of src/ (#760, #799). Not a rig itself.
import fs from 'node:fs';
import path from 'node:path';

/** node_modules + build/ of the repo into a rig copy: bus-binding.ts finds the ABI-127 better-sqlite3 in <root>/build/bus-abi, and CI's node_modules holds the Electron one — a copy without build/ cannot open the bus DB (#760, #799). */
export function linkRuntime(repo, dir) {
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dir, 'node_modules'));
  if (fs.existsSync(path.join(repo, 'build'))) fs.symlinkSync(path.join(repo, 'build'), path.join(dir, 'build'));
}

/** The `not ok` blocks of a TAP run: name + the first lines of its error — a dirty control must never be nameless. */
export function failureReport(stdout, stderr = '') {
  const out = [];
  const lines = stdout.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*not ok /.test(lines[i])) continue;
    out.push(lines[i].trim());
    for (let j = i + 1; j < lines.length && j < i + 40 && !/^\s*\.\.\.$/.test(lines[j]); j++) if (/^\s*error:/.test(lines[j])) { out.push(...lines.slice(j, j + 4).map((l) => '    ' + l.trim())); break; }
  }
  if (!out.length) out.push(`(no \`not ok\` line in the TAP output; exit status above) stderr tail: ${stderr.slice(-600)}`);
  return out.join('\n');
}
