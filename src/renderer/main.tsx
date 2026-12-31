import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import './machine.css';
// Fleet Pause UI (#257) — its own sheet (styles.css is appended to by every wave).
import './pause-ui.css';
// Vague endormie (#429) — the mark on the coordinator's row, the dimmed members.
import './asleep-wave.css';
import './fanout-loop-phase.css';
// Orca-style sidebar (layout C, 2026-10-31) — overrides styles.css's older sidebar rules.
import './sidebar-orca.css';
import './space-name.css';
// Structured agent-view styles — three cascade layers, LAST WINS:
//   1. agent-view-defaults.css   (A3) component structural defaults
//   2. agent-view-structure.css  (A2) layout / DOM scaffolding
//   3. agent-view-theme.css      (A5) design system — tokens + visual language,
//      imported last so it supersedes the two structural layers above.
import './agent-view-defaults.css';
import './agent-view-structure.css';
import './agent-view-theme.css';
// Flat (Claude-Code-desktop) finish — removes the remaining hardcoded "glass"
// (gradients / backdrop-filters / gradient buttons) that don't route through the
// theme's --av-glow/--av-highlight tokens. Imported last so it wins the cascade.
import './agent-view-flat.css';
import './background-scripts.css';
import './slack-listening.css';
import '../shared/ipc';
import { installRendererCrashHandlers, initRendererLog, log } from './log';
import { ErrorBoundary } from './components/ErrorBoundary';

// Install BEFORE the first render so an exception thrown during initial mount
// is captured rather than lost — that's precisely the failure that leaves a
// blank window with no diagnosis. The level sync is async and best-effort;
// until it resolves we log at the `info` default, so nothing is dropped.
installRendererCrashHandlers();
void initRendererLog();
log.info(`renderer starting (ua=${navigator.userAgent})`);

const root = createRoot(document.getElementById('root')!);
root.render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
