// Test-only (#1213, src/main/inflight-history.test.ts bundles it): a backfilled history as the desktop shows it — the real renderer
// store's merge, the real render items and the real row component, rendered to static HTML.
import { renderToStaticMarkup } from 'react-dom/server';
import { useStore } from '../../../store';
import { ItemSlot } from '../../AgentView';
import { RewindContext } from '../rewind-context';
import { buildRenderItems } from '../../../../shared/agent-render-items';
import { canForkFrom } from '../../../../shared/fork-session';
import type { AgentEvent } from '../../../../shared/types';

/** One HTML string per row of the transcript, in reading order. */
export function transcriptRows(workspaceId: string, history: AgentEvent[]): string[] {
  useStore.getState().applyAgentHistory(workspaceId, history);
  const messages = useStore.getState().agentSessions[workspaceId].messages;
  const rewind = {
    onPreview: async () => ({ canRewind: true }),
    onConfirm: async () => {},
    busy: false,
    onFork: async () => {},
    canFork: (id: string) => canForkFrom(messages, id),
  };
  return buildRenderItems(messages).map((item) =>
    renderToStaticMarkup(
      <RewindContext.Provider value={rewind}>
        <ItemSlot item={item} />
      </RewindContext.Provider>,
    ),
  );
}
