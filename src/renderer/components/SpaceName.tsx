// A sidebar row's name (GLOSSARY.md "Nom d'espace"): rôle in its family's colour and name, the row's right edge, and the header of a merged ticket.
import type { Workspace } from '../../shared/types';
import { BackgroundScriptsCount } from './BackgroundScripts';
import { SlackListeningMark } from './SlackListenings';
import { roleLook, rowName, ticketText, type TicketGroup } from '../../shared/space-name';
import { AgentBrowsingMark } from './AgentBrowsingMark';

export function SpaceName({ w, above }: { w: Workspace; /** the ticket's name when a line above already prints it */ above?: string }) {
  const role = roleLook(w);
  return (
    <span className="sn">
      {role && <em className={`sn-role sn-${role.family}`}>{role.word}</em>}
      <span className="sn-text">{rowName(w, above)}</span>
    </span>
  );
}

/** The row's right edge: the two aligned columns (running scripts, then the ticket — once per ticket: its first row, or its merged header), the Slack écoute mark left of them. */
export function RowRight({ w, showTicket = true }: { w: Workspace; showTicket?: boolean }) {
  return (
    <span className="row-right">
      <AgentBrowsingMark w={w} />
      <SlackListeningMark wsId={w.id} />
      <BackgroundScriptsCount wsId={w.id} />
      {w.ticket && showTicket && <span className="sn-ticket">{ticketText(w.ticket)}</span>}
    </span>
  );
}

/** A merged ticket, folded to one line; a click shows its agents again. */
export function TicketHeader({ group, depth, open, onToggle, inTree }: {
  group: TicketGroup; depth: number; open: boolean; onToggle: () => void; inTree: boolean;
}) {
  return (
    <button className={`ticket-head${inTree ? ' ws-in-selected-tree' : ''}`} style={{ '--ws-depth': depth } as React.CSSProperties} aria-expanded={open}
      title={`${group.name} — ${open ? 'hide' : 'show'} its ${group.ids.length} agent${group.ids.length === 1 ? '' : 's'}`} onClick={onToggle}>
      <span className="sn-check" aria-hidden>✓</span>
      <span className="sn-text">{group.name}</span>
      <span className="sn-merged">fusionné</span>
      <span className="sn-ticket">{ticketText(group.ticket)}</span>
    </button>
  );
}
