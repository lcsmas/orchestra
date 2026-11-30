import fs from 'node:fs';
import path from 'node:path';
import { loopMemberSkillNames, type SkillText } from '../shared/loop-member-skills.ts';

/** #741: the names (as the CLI's `skills` option spells them: dir name, `plugin:skill`) a loop member keeps — project, user and enabled-plugin skills (`pluginDirs`), judged on their full SKILL.md. A dir with no readable SKILL.md is not a skill and is left out. */
export async function loopMemberSkillsOf(projectDir: string | undefined, configDir: string, pluginDirs: Array<{ dir: string; name: string }>): Promise<string[]> {
  const found: Array<{ name: string; dir: string }> = [];
  for (const root of [...(projectDir ? [path.join(projectDir, '.claude', 'skills')] : []), path.join(configDir, 'skills')]) {
    let entries: string[] = [];
    try { entries = await fs.promises.readdir(root); } catch { continue; }
    for (const name of entries) if (!found.some((f) => f.name === name)) found.push({ name, dir: path.join(root, name) });
  }
  for (const p of pluginDirs) if (!found.some((f) => f.name === p.name)) found.push(p);
  const texts: SkillText[] = [];
  for (const f of found) {
    let body: string;
    try { body = await fs.promises.readFile(path.join(f.dir, 'SKILL.md'), 'utf8'); } catch { continue; }
    texts.push({ name: f.name, description: /^description:\s*(.+)$/m.exec(body.slice(0, 4000))?.[1] ?? '', body });
  }
  return loopMemberSkillNames(texts);
}
