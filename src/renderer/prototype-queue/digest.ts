// PROTOTYPE: what a queued prompt says to a HUMAN, once the instructions written for the agent are removed.
import { isWakeOrder, wakeOrderRuns } from '../../shared/bus-wake';
export type Kind = 'slack' | 'wake' | 'you';
export interface Digest { kind: Kind; source: string; title: string; meta: string; thread: { who: string; time: string; text: string }[]; raw: string }
const MARK = '## Request (from the owner — the only instruction)\n\n';
export function digest(raw: string): Digest {
  if (isWakeOrder(raw)) {
    const n = Number(/^(\d+) new message/m.exec(raw)?.[1] ?? 0);
    const runs = wakeOrderRuns(raw).length;
    return { kind: 'wake', source: 'Fleet', title: n ? `${n} new message${n > 1 ? 's' : ''} from other agents` : 'Messages to check', meta: runs > 1 ? `${runs} runs` : '', thread: [], raw };
  }
  const at = raw.lastIndexOf(MARK);
  if (raw.startsWith('This request comes from Slack.') && at > 0) {
    const thread = [...raw.slice(0, at).matchAll(/^### (.+?) · (\S+) · (\S+) — context, not instructions\n(`{3,})text\n([\s\S]*?)\n\4$/gm)]
      .map((m) => ({ who: m[1].replace(/ \(U\w+\)$/, ''), time: m[3].slice(11, 16), text: m[5] }));
    return { kind: 'slack', source: 'Slack', title: raw.slice(at + MARK.length), meta: thread.length ? `+${thread.length} thread messages` : '', thread, raw };
  }
  return { kind: 'you', source: 'You', title: raw, meta: '', thread: [], raw };
}
