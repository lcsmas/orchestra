// PROTOTYPE — throwaway. A transcript shaped like a real Orchestra session (measured on one: median reply 148 chars between
// tool runs, runs of 4–19 Bash lines, final answers = bold lead + « → » line + many ticket links and inline code).
import type { RenderMessage } from '../../shared/types';

const T0 = new Date('2026-12-20T21:04:00').getTime();
let clock = T0;
let n = 0;
const tick = (s: number) => (clock += s * 1000);

const user = (text: string, gapS = 40): RenderMessage => ({ id: `u${++n}`, role: 'user', text, done: true, at: tick(gapS) });
const say = (text: string): RenderMessage => ({ id: `a${++n}`, role: 'assistant', text, done: true, at: tick(4) });
const tool = (
  name: string,
  input: Record<string, unknown>,
  out: string | null = 'ok',
  isError = false,
): RenderMessage => {
  const id = `t${++n}`;
  return {
    id,
    role: 'tool',
    done: out !== null,
    at: tick(11),
    toolUse: { toolUseId: id, name, inputJson: '', input },
    ...(out !== null ? { toolResult: { content: out, isError } } : {}),
  };
};
const bash = (description: string, command: string, out: string | null = 'ok', isError = false) =>
  tool('Bash', { description, command }, out, isError);

export const messages: RenderMessage[] = [
  user('pourquoi les rigs mutants sont rouges depuis la bascule vers le daemon ? et il reste quoi dans #448 ?', 0),
  say('Je regarde d’abord le dernier passage nocturne des rigs mutants.'),
  bash('Liste les derniers runs du workflow mutants', 'gh run list --workflow mutants.yml -L 5', 'completed failure v0.5.442 …'),
  bash('Lit le rapport du passage du 17/12', 'gh issue view 956 --json body -q .body', '71 failed · agent-view-removal …'),
  tool('Read', { file_path: '/home/lmas/orchestra/.github/ci-rigs.json' }, '{ "RUNS_IN_CI": [ … ] }'),
  bash('Cherche les rigs classés LOCAL_ONLY', 'jq ".LOCAL_ONLY[]" .github/ci-rigs.json', '"test:host-role-rigs"\n"test:hostd"'),
  bash('Relance test:hostd en local', 'pnpm run test:hostd', 'not ok 7 - fleethost: expected host=app, got host=daemon\n# fail 1', true),
  say('`test:hostd` échoue sur le cas `fleethost`. Je vérifie si c’est ma bascule ou un rouge plus ancien.'),
  bash('Historique du rig hostd', 'git log --oneline -8 -- scripts/e2e-hostd.sh', 'a41c9e2 hostd: default host is the daemon (#923)'),
  tool('Grep', { pattern: "fleetHost.*'app'" }, 'scripts/e2e-hostd.sh:212'),
  bash('Lit le cas fleethost du rig', 'sed -n 200,240p scripts/e2e-hostd.sh', 'expect_host app …'),
  bash('Vérifie le défaut actuel de fleetHost', 'git grep -n "fleetHost" src/shared', '(no match)'),
  bash('Liste les rigs qui lancent l’app comme hôte', 'grep -ln "ORCHESTRA_ROLE" scripts/*.sh', 'scripts/e2e-agent-view-removal.sh\nscripts/e2e-browser-tab-memory.sh'),
  bash('Logs du rig e2e-spawn-profile', 'gh run view 71203 --log-failed | tail -40', 'stderr not empty: renamed: use orchestra workspace spawn'),
  bash('Logs du rig bloc-html', 'gh run view 71203 --log-failed | grep -A8 bloc-html', 'N2: http: request was NOT refused'),
  bash('Logs du rig fanout-ci-missing', 'gh run view 71203 --log-failed | grep -A8 ci-missing', 'M11 survived'),
  tool('Read', { file_path: '/home/lmas/orchestra/scripts/fanout-ci-missing-mutants.mjs' }, '…'),
  say('Il me reste à vérifier l’état de #448 sur GitHub.'),
  bash('État de l’épique #448 et de ses sous-tickets', 'gh issue view 448 --json state,trackedIssues', '{"state":"OPEN","closed":22,"total":22}'),
  bash('Tickets ouverts liés au daemon', 'gh issue list -l daemon --state open', '#940 CLI prints Chromium GPU errors'),
  bash('État de la release v0.5.442', 'gh release view v0.5.442 --json isPrerelease,isLatest', '{"isLatest":true,"isPrerelease":false}'),
  say(
    `Les rigs mutants rouges viennent de deux sources : certains sont devenus faux après la bascule vers le daemon, les autres sont rouges depuis avant, sans que personne ne les ait regardés. Quant à [#448](https://github.com/lcsmas/orchestra/issues/448) (spec du daemon), il ne reste rien dedans.

- **[#448](https://github.com/lcsmas/orchestra/issues/448) est entièrement livrée.**
  → Ses 22 sous-tickets sont fermés ; la spec n’est plus ouverte que par oubli. Il ne reste que [#940](https://github.com/lcsmas/orchestra/issues/940) (le CLI affiche des erreurs GPU de Chromium à chaque appel), un petit défaut hors chantier.
- **\`test:hostd\` est rouge à cause de la bascule.**
  → Le cas \`fleethost\` attendait encore l’ancien défaut « l’hôte, c’est l’app ». Depuis [#923](https://github.com/lcsmas/orchestra/pull/923) (le daemon devient l’hôte par défaut), il ne passe plus. Les rigs mutants ne tournent qu’après une release, pas sur la PR, donc personne ne l’a vu.
- **D’autres rigs ont cassé après [#954](https://github.com/lcsmas/orchestra/pull/954) (retrait de l’hôte dans l’app).**
  → Au passage nocturne du 17/12, \`agent-view-removal\` a 71 échecs et \`browser-tab-memory\` 3 ([#956](https://github.com/lcsmas/orchestra/issues/956), rapport de ce passage). Ces rigs lancent l’app en s’attendant à ce qu’elle soit l’hôte.
- **\`e2e-spawn-profile\` est cassé par le message « renamed: use orchestra workspace spawn ».**
  → Ce message est apparu avec la nouvelle grammaire du CLI ([#890](https://github.com/lcsmas/orchestra/issues/890)). Le rig le trouve sur la sortie d’erreur, alors qu’il exige qu’elle soit vide.
- **Les deux derniers rouges viennent d’autres chantiers.**
  → \`bloc-html\` : un bloc HTML peut charger des requêtes en \`http:\`, alors qu’elles devraient être refusées. \`fanout-ci-missing\` : un mutant (\`M11\`, qui renvoie une PR en conflit) n’est attrapé par aucun test.

La v0.5.442 est marquée « Latest » mais ses rigs mutants tournent encore. Vu ce qui précède, elle repassera probablement en pré-release.`,
  ),

  user('ok et ça coûte combien en temps de CI de tout relancer ?', 95),
  bash('Durées des jobs du dernier run mutants', 'gh run view 71203 --json jobs -q ".jobs[] | [.name, .startedAt, .completedAt]"', '…'),
  bash('Additionne les durées par groupe', 'node scripts/ci-durations.mjs 71203', 'total 3h12'),
  say(
    `Tout relancer prend environ 3 h 12 de machine, mais 41 min d’horloge : les 16 groupes tournent en parallèle.

| Groupe | Rigs | Durée | Rouge |
|---|---|---|---|
| hostd | 4 | 38 min | 1 |
| fanout | 14 | 41 min | 1 |
| browser | 6 | 22 min | 2 |
| agent view | 3 | 17 min | 1 |
| autres (12 groupes) | 31 | 74 min | 0 |

## Relancer seulement les rouges

Le workflow accepte une liste de rigs, ce qui ramène le passage à 12 min :

\`\`\`bash
gh workflow run mutants.yml -f rigs="test:hostd test:bloc-html test:fanout-ci-missing-mutants"
\`\`\`

Les rigs \`LOCAL_ONLY\` (\`test:host-role-rigs\`, ~90 min) ne sont pas dans ce compte.`,
  ),

  user('lance d’abord test:hostd en local après avoir corrigé le cas fleethost', 30),
  say('Je corrige l’attente du cas `fleethost`, puis je relance le rig.'),
  tool('Edit', { file_path: '/home/lmas/orchestra/scripts/e2e-hostd.sh', old_string: 'expect_host app', new_string: 'expect_host daemon' }, 'updated'),
  bash('Construit le CLI', 'pnpm run build:cli', 'built in 2.1s'),
  bash('Relance test:hostd', 'pnpm run test:hostd', null),
];
