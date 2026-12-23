// PROTOTYPE (throwaway). Question: how should prompts queued behind a running turn look, so they stop eating the pane?
// Three variants + the current tray, switchable via ?variant=, on the real StructuredView. Run: pnpm proto:queue
import { overrides } from './stub';
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import '../agent-view-defaults.css';
import '../agent-view-structure.css';
import '../agent-view-theme.css';
import '../agent-view-flat.css';
import '../background-scripts.css';
import './prototype.css';
import { StructuredView } from '../components/StructuredView';
import { useStore } from '../store';
import { emptySession } from '../../shared/agent-events';
import type { AgentQueuedPrompt, RenderMessage } from '../../shared/types';
import { fixtureMessages, fixtureQueue } from './fixture';
import { PrototypeSwitcher } from './PrototypeSwitcher';

const WS = 'proto';
const setQueue = (f: (q: AgentQueuedPrompt[]) => AgentQueuedPrompt[]) =>
  useStore.setState((s) => {
    const q = f(s.agentSessions[WS].queuedPrompts).map((e, i, a) => (i === a.length - 1 ? { ...e, coalesceWithNext: false } : e));
    return { agentSessions: { ...s.agentSessions, [WS]: { ...s.agentSessions[WS], queuedPrompts: q } } };
  });
Object.assign(overrides, {
  agentSdkHistory: async () => [],
  agentSdkQueueRemove: async (_w: string, id: string) => setQueue((q) => q.filter((e) => e.id !== id)),
  agentSdkQueueEdit: async (_w: string, id: string, text: string) => setQueue((q) => q.map((e) => (e.id === id ? { ...e, text } : e))),
  agentSdkQueueCoalesce: async (_w: string, id: string, on: boolean) => setQueue((q) => q.map((e) => (e.id === id ? { ...e, coalesceWithNext: on } : e))),
  agentSdkQueueMove: async (_w: string, id: string, dir: number) =>
    setQueue((q) => {
      const i = q.findIndex((e) => e.id === id), j = i + dir;
      if (i < 0 || j < 0 || j >= q.length) return q;
      const n = [...q];
      [n[i], n[j]] = [n[j], n[i]];
      return n;
    }),
});
useStore.setState({
  agentSessions: {
    [WS]: { ...emptySession(WS), sessionId: 's', model: 'claude-opus-5-6', running: true, turnStartedAt: Date.now() - 48_000, messages: fixtureMessages as RenderMessage[], queuedPrompts: fixtureQueue },
  },
});
createRoot(document.getElementById('root')!).render(
  <div className="pq-page">
    <div className="pane"><StructuredView workspaceId={WS} isActive /></div>
    <PrototypeSwitcher onReset={() => setQueue(() => fixtureQueue)} />
  </div>,
);
