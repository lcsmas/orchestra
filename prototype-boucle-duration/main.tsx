// PROTOTYPE, throwaway — mounts the real NoAgentPane in a plain browser page; data = the real journals, read-only.
import { createRoot } from 'react-dom/client';
import '../src/renderer/styles.css';
import '../src/renderer/agent-view-defaults.css';
import '../src/renderer/agent-view-structure.css';
import '../src/renderer/agent-view-theme.css';
import '../src/renderer/agent-view-flat.css';
import './prototype.css';
const name = 'orchestra · boucle-feature-report-1044';
(window as any).orchestra = new Proxy({ noAgentPane: () => fetch(`/proto/pane${location.search}`).then((r) => r.json()) } as any, { get: (t, k) => t[k] ?? (() => Promise.resolve(null)) });
const { useStore } = await import('../src/renderer/store');
const { NoAgentPane } = await import('../src/renderer/components/NoAgentPane');
useStore.setState({ workspaces: [{ id: 'proto', name }] } as any);
createRoot(document.getElementById('root')!).render(<div className="av-view active"><NoAgentPane workspaceId="proto" isActive /></div>);
