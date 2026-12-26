// #977 — the Boucle's phase on a NO-AGENT workspace's sidebar row (« différée — 21/12 09:07 + #965 fermé » / « en cours — 2/5 fusionnés » / « terminée — … » / « arrêtée »), instead of an `idle` that read the same for a waiting, a running and a finished Boucle.
// Read by the host from the run's journal (`noAgentPane(id, true)` = the phase only, no log); a workspace with no Boucle (a plain script) renders nothing: its row stays as it is.
import { useEffect, useState } from 'react';
import type { Workspace } from '../../shared/types';
import type { FanoutLoopPhase } from '../../shared/noagent-pane';

/** How often the row asks the host again (the journal moves at the loop's pace; a no-agent command ends with no push). */
export const PHASE_POLL_MS = 3000;

export function useFanoutLoopPhase(wsId: string | null): FanoutLoopPhase | null {
  const [phase, setPhase] = useState<FanoutLoopPhase | null>(null);
  useEffect(() => {
    if (!wsId) { setPhase(null); return; }
    let cancelled = false;
    const ask = (): void => {
      void window.orchestra.noAgentPane(wsId, true).then((d) => { if (!cancelled) setPhase(d?.phase ?? null); }).catch(() => { /* keep the last phase: the host may be restarting */ });
    };
    ask();
    const t = setInterval(ask, PHASE_POLL_MS);
    return () => { cancelled = true; clearInterval(t); };
  }, [wsId]);
  return phase;
}

/** The one-line note under the name of a no-agent row; nothing for a workspace that owns no Boucle. */
export function FanoutLoopPhaseNote({ w, onMerged }: { w: Pick<Workspace, 'id' | 'noAgent'>; /** told the merged tickets when they change: their rows fold */ onMerged?: (wsId: string, tickets: string[]) => void }) {
  const phase = useFanoutLoopPhase(w.noAgent === true ? w.id : null);
  const merged = phase?.merged?.join('\n') ?? '';
  useEffect(() => { if (w.noAgent && phase) onMerged?.(w.id, merged ? merged.split('\n') : []); }, [w.id, w.noAgent, phase === null, merged, onMerged]);
  if (!phase) return null;
  return (
    <div className={`ws-status-note boucle-phase boucle-phase-${phase.kind}`} data-fanout-loop-phase={phase.kind} data-ws={w.id} title={`Boucle — ${phase.text}`}>
      {phase.text}
    </div>
  );
}
