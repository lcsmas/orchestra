import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { followUp } from '../usage-gestures';
import { SelectionFrame } from './SelectionFrame';
import { ProtoRowRight } from '../prototype-row-right/RowRight'; // PROTOTYPE
import { SpaceName, TicketHeader } from './SpaceName';
import { orderByTicket, spaceLabel, ticketGroups, type TicketGroup } from '../../shared/space-name';
import { EmptyReposFold } from './EmptyReposFold';
import { GearIcon, GitHubIcon } from './icons';
import { SidebarAppearanceSettings } from './SidebarAppearanceSettings';
import { densityVars, useSidebarDensity } from '../sidebar-density';
import { buildParentOf, hiddenDotKind, isFolded as isRowFolded, repoColor, rollupStatus, rollupTitle, splitEmptyRepos } from '../sidebar-tree';
import { useStore } from '../store';
import type {
  ChecksForBranch,
  EnvStatusItem,
  PinnedTicket,
  RepoEntry,
  Workspace,
  WorkspaceStatus,
} from '../../shared/types';
import { isActionableStopReason } from '../../shared/usage-resume';
import { isScratchLike } from '../../shared/types';
import { dropIntent } from '../../shared/dnd-attach-zone';
import { repoSectionKeyOf, partitionOrchestratorRoots } from '../orchestrator-repo-grouping';
import {
  type DropTarget,
  dropTargetClass,
  nextDropTarget,
} from '../../shared/dnd-drop-target';
import { groupByHost, hostLabel } from '../host-grouping';
import { queuedTickets as selectQueuedTickets } from '../../shared/linear-tickets-queue';
import { AsksSection } from './AsksSection';
import { WorkspaceStatusGlyph, statusGlyphTitle } from './WorkspaceStatusGlyph';
import { QueueStallBadge } from './QueueStallBadge';
import { BootStallBadge } from './BootStall';
import { RowActionsPopover, useRowActionsPopover } from './RowActionsPopover';
import { InboxBell } from './InboxBell';
import { SoundSettings } from './SoundSettings';
import { BusSwitchSettings } from './BusSwitchSettings';
import { VoiceDictionarySettings } from './VoiceDictionarySettings';
import { LinearSettings } from './LinearSettings';
import { ModelDefaultsSettings } from './ModelDefaultsSettings';
import { BlocHtmlSettings } from './BlocHtmlSettings';
import { VagueEndormieSettings } from './VagueEndormieSettings';
import { MemoryGuardSettings } from './MemoryGuardSettings';
import { BrowserSettings } from './BrowserSettings';
import { AccesMobileSettings } from './AccesMobileSettings';
import { SlackBotSettings } from './SlackBotSettings';
import { RepoScriptsModal } from './RepoScriptsModal';
import { NewWorkspaceBranchPopover } from './NewWorkspaceBranchPopover';
import { UsageBars } from './UsageBars';
import { InsightsSection } from './Insights';
import { HelpIcon } from './Help';
import { AccountsSettings } from './AccountsSettings';
import {
  RepoAccountBadge,
  WorkspaceAccountBadge,
  WorkspaceContextBadge,
  WorkspaceRowAccountBadge,
} from './AccountBadge';
import { dialog } from './Dialog';
// #257 — fleet Pause UI (option A): the row parts + the floating panel; each renders nothing while the fleet is not under a pause.
import { PauseAwareGlyph, PauseRowActions, PauseRowBadge, PauseRowBar, PauseRowNote, PauseUnreadableStrip } from './pause/PauseRow';
import { WatchersStrip } from './WatchersStrip';
import { ClaudeCodeUpdateStrip } from './ClaudeCodeUpdateStrip';
import { SlackBotStrip } from './SlackBotStrip';
import { PauseMenuHost } from './pause/PauseMenu';
import { pauseDimClass } from '../../shared/pause-ui-view';
import { vagueDimClass } from '../../shared/vague-human';
import { VagueFoldHint, VagueRowBadge, VagueRowNote } from './VagueMark';
import { BackgroundScriptsCount } from './BackgroundScripts';
import { BouclePhaseNote } from './BouclePhase';
import { SANDBOX_PAUSED_TICKET } from '../../shared/sandbox-pause';
import { withExLabel } from '../../shared/former-branch';

interface Props {
  onNewFromRepo: () => void;
  onNewScratch: () => void;
  onNewOrchestrator: () => void;
}

/** Orca's repo identity chip (6px colour square + 10px lowercase name), on a spawned child whose repo its
 *  section header does not already say. */
function RepoChip({ label, color, title }: { label: string; color: string; title?: string }) {
  return (
    <span className="repo-chip" title={title}>
      <i style={{ background: color }} />
      {label}
    </span>
  );
}

/** Folded group summary: one state dot per hidden agent (first 5) + the count (Orca's summary pill). */
function HiddenAgentsDots({ hidden }: { hidden: Workspace[] }) {
  return (
    <span className="ws-hidden-dots">
      {hidden.slice(0, 5).map((h) => (
        <i key={h.id} className={`ws-hidden-dot ${hiddenDotKind(h)}`} />
      ))}
      <b>{hidden.length}</b>
    </span>
  );
}

/** Name tooltip + the agent's status note (the note no longer has its own line on the title-only row). */
/** The whole name (the row may cut it) and the branch it no longer shows. */
function nameTip(w: Workspace): string {
  return w.spaceName ? `${w.spaceName} · ${w.branch}` : w.branch;
}

function withStatusNote(title: string, w: Workspace): string {
  return w.statusText ? `${title}\n${statusNoteTitle(w)}` : title;
}

/** Compact relative age for the status-note tooltip: "3m", "2h", "5d". */
function formatAgeShort(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/** Tooltip for the agent-authored status note (`orchestra status`): the full
 * text plus freshness, so a stale note reads as stale at a glance. */
function statusNoteTitle(w: Workspace): string {
  if (!w.statusText) return '';
  const age = w.statusTextAt ? ` — updated ${formatAgeShort(Date.now() - w.statusTextAt)} ago` : '';
  return `${w.statusText}${age} (agent-reported)`;
}

/** Red CI pill — rendered ONLY when the branch's newest run set is failing
 * (green/running CI is quiet by design; failures are the signal). Clicking
 * hands the failing run to the workspace's agent ("fix broken checks"). */
function CiBadge({ checks, onFix }: { checks?: ChecksForBranch; onFix: () => void }) {
  if (!checks || checks.state !== 'fail') return null;
  return (
    <button
      className="ci-badge fail"
      title={`CI failing${checks.name ? `: ${checks.name}` : ''} — click to hand the failing logs to this workspace's agent`}
      aria-label="CI failing — hand to agent to fix"
      onClick={(e) => {
        e.stopPropagation();
        onFix();
      }}
    >
      CI ✗
    </button>
  );
}

function ChipIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
    </svg>
  );
}

function PhoneIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="6.5" y="2" width="11" height="20" rx="2" />
      <path d="M11 18.5h2" />
    </svg>
  );
}

// Hash in a speech bubble — Settings > Bot Slack (#813).
function SlackIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 5.5h16v10H12l-4 3.5v-3.5H4z" />
      <path d="M10 8v5M14 8v5M8.5 9.5h7M8.5 11.5h7" />
    </svg>
  );
}

// Globe — Settings > Browser (profils navigateur, #400).
function GlobeIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9.5" />
      <path d="M2.5 12h19M12 2.5c2.6 2.7 3.9 5.9 3.9 9.5s-1.3 6.8-3.9 9.5c-2.6-2.7-3.9-5.9-3.9-9.5S9.4 5.2 12 2.5z" />
    </svg>
  );
}

// Code-in-a-frame — Settings > Bloc HTML (#418).
function BlocHtmlIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M10 9.5 7.5 12l2.5 2.5M14 9.5l2.5 2.5-2.5 2.5" />
    </svg>
  );
}

function MemoryIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="2" y="6" width="20" height="11" rx="1.5" />
      <path d="M6 17v3M10 17v3M14 17v3M18 17v3M6 10.5h3M11 10.5h3" />
    </svg>
  );
}

function BellIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

export function ZapIcon() {
  // Lucide `zap` — a quick, throwaway scratch session. Exported so the
  // toolbar scratch chip and welcome screen reuse the same glyph.
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  // Lucide `chevron-down`, rotated by CSS so the open/closed transition
  // animates. Points down when expanded, left when collapsed.
  return (
    <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor"
      strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round"
      className={`ws-chevron-svg${open ? ' open' : ''}`} aria-hidden="true" focusable="false">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function OrchestratorIcon() {
  // Lucide `network` — a node branching to two children, evoking an
  // orchestrator delegating to the agents it spawns.
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="9" y="2" width="6" height="6" rx="1" />
      <rect x="2" y="16" width="6" height="6" rx="1" />
      <rect x="16" y="16" width="6" height="6" rx="1" />
      <path d="M12 8v4M12 12H5v4M12 12h7v4" />
    </svg>
  );
}

function FolderPlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M1.5 3A1.5 1.5 0 0 1 3 1.5h3.09a1.5 1.5 0 0 1 1.06.44l.91.91H13A1.5 1.5 0 0 1 14.5 4.35V5.5H13V4.35a.35.35 0 0 0-.35-.35H7.65a.5.5 0 0 1-.35-.15l-1.06-1.06a.5.5 0 0 0-.35-.14H3a.5.5 0 0 0-.5.5v8.35a.35.35 0 0 0 .35.35H7.5V13H2.85a1.35 1.35 0 0 1-1.35-1.35V3ZM12 8a.5.5 0 0 1 .5.5V11h2.5a.5.5 0 0 1 0 1H12.5v2.5a.5.5 0 0 1-1 0V12H9a.5.5 0 0 1 0-1h2.5V8.5A.5.5 0 0 1 12 8Z"
      />
    </svg>
  );
}

function ArchiveIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M2 2h12a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-0.2v7.4A1.6 1.6 0 0 1 12.2 15H3.8A1.6 1.6 0 0 1 2.2 13.4V6H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm1 1v2h10V3H3Zm0.2 3v7.4c0 .33.27.6.6.6h8.4c.33 0 .6-.27.6-.6V6H3.2Zm3.3 2h3a.5.5 0 0 1 0 1h-3a.5.5 0 0 1 0-1Z"
      />
    </svg>
  );
}

function BookmarkIcon({ filled }: { filled: boolean }) {
  // Lucide `bookmark` — the manual "come back to this later" unread tag.
  // Filled while the tag is on so the toggle reads at a glance.
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" focusable="false">
      <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
    </svg>
  );
}

/** Hover toggle for the manual unread tag. Rendered on every non-archived
 * row's action strip; the always-visible indicator (accent dot by the name)
 * is rendered separately so it shows without hovering. */
/** #640 — a no-agent workspace's row: start its command again (the same host action as `orchestra restart <id>`; a live command is left alone). */
function NoAgentRestart({ w, onDone }: { w: Workspace; onDone: () => void }) {
  if (w.noAgent !== true) return null;
  return (
    <button
      className="ws-icon-btn"
      title="Start its command again (a command that is still running is left alone)"
      aria-label={`Restart the command of ${w.name}`}
      onClick={(e) => {
        e.stopPropagation();
        onDone();
        void window.orchestra.restartAgent(w.id).catch((err) => console.error('restart of a no-agent command failed', err));
      }}
    >
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M21 12a9 9 0 1 1-3.18-6.86" />
        <polyline points="21 4 21 9 16 9" />
      </svg>
    </button>
  );
}

function UnreadToggle({
  w,
  onToggle,
}: {
  w: Workspace;
  onToggle: (e: React.MouseEvent, w: Workspace) => void;
}) {
  return (
    <button
      className={`ws-icon-btn${w.markedUnread ? ' unread-on' : ''}`}
      title={
        w.markedUnread
          ? 'Clear the unread tag'
          : 'Tag as unread — leave a come-back-to-this-later marker'
      }
      aria-label={w.markedUnread ? `Clear unread tag on ${spaceLabel(w)}` : `Tag ${spaceLabel(w)} as unread`}
      aria-pressed={!!w.markedUnread}
      onClick={(e) => onToggle(e, w)}
    >
      <BookmarkIcon filled={!!w.markedUnread} />
    </button>
  );
}

function SandboxUploadIcon() {
  // Cloud with an up arrow — "ship this workspace to the always-on sandbox".
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M4.5 13a3.5 3.5 0 0 1-.46-6.97 4.5 4.5 0 0 1 8.83.96A3 3 0 0 1 12 13h-1.5v-1H12a2 2 0 0 0 .32-3.97l-.72-.12-.06-.73a3.5 3.5 0 0 0-6.87-.74l-.17.6-.62.04A2.5 2.5 0 0 0 4.5 12h1v1h-1Zm3.5-6 2.5 2.6-.7.72L8.5 9v5h-1V9L6.2 10.32l-.7-.72L8 7Z"
      />
    </svg>
  );
}

function SandboxDownloadIcon() {
  // Cloud with a down arrow — "return this workspace to this machine" (eject).
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M4.5 13a3.5 3.5 0 0 1-.46-6.97 4.5 4.5 0 0 1 8.83.96A3 3 0 0 1 12 13h-1.5v-1H12a2 2 0 0 0 .32-3.97l-.72-.12-.06-.73a3.5 3.5 0 0 0-6.87-.74l-.17.6-.62.04A2.5 2.5 0 0 0 4.5 12h1v1h-1Zm3.5 1-2.5-2.6.7-.72L7.5 12V7h1v5l1.3-1.32.7.72L8 14Z"
      />
    </svg>
  );
}

function RestoreIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M8 3a5 5 0 1 1-4.9 6h1.05A4 4 0 1 0 8 4V5.6L5.5 3.8 8 2v1Z"
      />
    </svg>
  );
}

function UsersIcon() {
  // Lucide `users` — accounts. Same stroke family as the gear/setup icons.
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

function SetupIcon() {
  // Lucide `info` — a calm "heads up, optional setup" marker, not an alarm.
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M6 2h4a1 1 0 0 1 1 1v1h3a.5.5 0 0 1 0 1h-.6l-.77 8.47A1.5 1.5 0 0 1 11.14 15H4.86a1.5 1.5 0 0 1-1.49-1.53L2.6 5H2a.5.5 0 0 1 0-1h3V3a1 1 0 0 1 1-1Zm0 2h4V3H6v1Zm-2.4 1 .77 8.41a.5.5 0 0 0 .49.47h6.28a.5.5 0 0 0 .5-.47L12.4 5H3.6Zm2.4 2a.5.5 0 0 1 1 0v5a.5.5 0 0 1-1 0V7Zm3 0a.5.5 0 0 1 1 0v5a.5.5 0 0 1-1 0V7Z"
      />
    </svg>
  );
}

// Exact Lucide paths — clean, well-balanced strokes. Rendered at 13×13 with
// 1.6-weight strokes on a 24-viewBox so lines stay crisp and airy.
const ICON_PROPS = {
  viewBox: '0 0 24 24',
  width: 13,
  height: 13,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  focusable: false as const,
  shapeRendering: 'geometricPrecision',
};

/** Lucide `arrow-up` — commits made locally that origin has not seen yet. */
function UnpushedIcon() {
  return (
    <svg {...ICON_PROPS}>
      <path d="m5 12 7-7 7 7" />
      <path d="M12 19V5" />
    </svg>
  );
}

// Linear's mark, simplified to a single tilted-square glyph at the icon size.
/** Linear's actual brand mark — a disc sliced by diagonal gaps into four
 * bands that shrink toward the bottom-left. Path from simple-icons (CC0; the
 * mark itself remains Linear's trademark, used here only to link to Linear).
 *
 * This was previously a rotated square, i.e. a generic hollow diamond that
 * looked nothing like Linear.
 *
 * It is a FILLED mark, not line art, so it deliberately does NOT spread
 * ICON_PROPS: those set `fill: none` + `stroke: currentColor`, which would
 * outline each of the four bands (a double-edged mess) or render nothing at
 * all. Fill and stroke are set explicitly here instead. */
function LinearIcon() {
  return (
    <svg viewBox="0 0 24 24" width={11} height={11} fill="currentColor" stroke="none"
      aria-hidden="true" focusable={false} shapeRendering="geometricPrecision">
      <path d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z" />
    </svg>
  );
}

/**
 * One pinned Linear ticket in the sidebar's Tickets section.
 *
 * Deliberately NOT a workspace row, in two ways that matter:
 *  - the leading glyph is a hollow DIAMOND (`.ticket-dot`, a CSS rotated
 *    square), never the round ring/dot a workspace row uses
 *    (`WorkspaceStatusGlyph`), so a ticket can never be misread as an agent
 *    that is running or waiting;
 *  - clicking opens the issue in Linear and never calls `setActive`, which
 *    keys off the workspace list — a ticket id there would resolve to no
 *    workspace and blank the main pane.
 */
export function TicketRow({
  ticket,
  repos,
  onOpen,
  onSpawn,
  onRemove,
}: {
  ticket: PinnedTicket;
  repos: RepoEntry[];
  onOpen: () => void;
  onSpawn: (ticket: PinnedTicket) => void;
  onRemove: (identifier: string) => void;
}) {
  // Linear's `state.type` is the coarse category Linear itself defines
  // (backlog/unstarted/started/…); `state.name` is workspace-configurable free
  // text ("In Progress", "Doing", "En cours"), so tint on type and DISPLAY name.
  const stateType = ticket.state?.type ?? 'unstarted';
  const stateName = ticket.state?.name ?? '';
  // Spawning needs a repo. Prefer the ticket's earmarked one; fall back to the
  // only registered repo when there is exactly one (unambiguous). Otherwise the
  // button is disabled with a title saying why, rather than guessing.
  const repoPath = ticket.repoPath ?? (repos.length === 1 ? repos[0].path : undefined);
  return (
    <div
      className="ticket-item"
      onClick={onOpen}
      title={`${ticket.identifier} — ${ticket.title}\nOpen in Linear`}
    >
      <span className={`ticket-dot ${stateType}`} aria-hidden="true" />
      <div className="ticket-body">
        <div className="ticket-name-row">
          <span className="ticket-id">{ticket.identifier}</span>
          <span className="ticket-title">{ticket.title}</span>
          {stateName && <span className={`state-chip ${stateType}`}>{stateName}</span>}
          <button
            className="ticket-btn"
            title={
              repoPath
                ? `Start an agent on ${ticket.identifier}`
                : 'Pick a repo first (orchestra ticket add --repo <path>)'
            }
            aria-label={`Start an agent on ${ticket.identifier}`}
            disabled={!repoPath}
            onClick={(e) => {
              e.stopPropagation();
              if (repoPath) onSpawn(ticket);
            }}
          >
            →
          </button>
          <button
            className="ticket-btn remove"
            title={`Un-pin ${ticket.identifier} (does not change the issue in Linear)`}
            aria-label={`Un-pin ${ticket.identifier}`}
            onClick={(e) => {
              e.stopPropagation();
              onRemove(ticket.identifier);
            }}
          >
            ✕
          </button>
        </div>
      </div>
    </div>
  );
}

function LogsIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3 2.25h7L13 5v8.75H3V2.25Z M9.5 2.5V5.5H13 M5.25 8h5.5 M5.25 10.5h5.5"
      />
    </svg>
  );
}

/** Lucide `radio-tower` — the fleet bus: one channel every agent speaks on. */
function BusIcon({ size = 15 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4.9 16.1C1 12.2 1 5.8 4.9 1.9" />
      <path d="M7.8 4.7a6.14 6.14 0 0 0-.8 7.5" />
      <circle cx="12" cy="9" r="2" />
      <path d="M16.2 4.8c2 2 2.26 5.11.8 7.47" />
      <path d="M19.1 1.9a9.96 9.96 0 0 1 0 14.2" />
      <path d="M9.5 18h5" />
      <path d="m8 22 4-11 4 11" />
    </svg>
  );
}

function ResourcesIcon() {
  // A pulse/heartbeat trace — the Resources page is a live monitor.
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M1.5 8.5h3l1.5-4 3 7 1.5-3h4"
      />
    </svg>
  );
}

/** A workspace paired with its depth in the orchestrator→children tree. Depth 0
 * is a root (no live parent); each spawned child sits one level deeper than the
 * orchestrator that spawned it. */
interface TreeRow {
  ws: Workspace;
  depth: number;
}

/** Spawn forest derived from the active workspace set. A workspace spawned via
 * `/spawn` carries the `parentId` of the workspace that spawned it; this links
 * them into trees. A "root" is any workspace whose `parentId` is absent or
 * points outside the set (parent deleted/archived) — dangling parents degrade
 * gracefully to roots. */
interface SpawnForest {
  /** parentId → its direct children, in reading order (`orderByTicket`). */
  childrenOf: Map<string, Workspace[]>;
  /** Workspaces with no live parent, in store order. */
  roots: Workspace[];
  /** id → its root ancestor (walking parentId up). A node maps to itself when
   * it is a root. Cycles (which should never occur) resolve to the node where
   * the walk first repeats, so the lookup always terminates. */
  rootOf: Map<string, Workspace>;
}

function buildSpawnForest(list: Workspace[]): SpawnForest {
  const byId = new Map(list.map((w) => [w.id, w]));
  const childrenOf = new Map<string, Workspace[]>();
  const roots: Workspace[] = [];
  for (const ws of list) {
    const parent = ws.parentId ? byId.get(ws.parentId) : undefined;
    if (parent) {
      const sibs = childrenOf.get(parent.id);
      if (sibs) sibs.push(ws);
      else childrenOf.set(parent.id, [ws]);
    } else {
      roots.push(ws);
    }
  }
  for (const [id, kids] of childrenOf) childrenOf.set(id, orderByTicket(kids)); // the agents of one ticket read as its story
  const rootOf = new Map<string, Workspace>();
  for (const ws of list) {
    let cur = ws;
    const seen = new Set<string>([cur.id]);
    for (;;) {
      const parent = cur.parentId ? byId.get(cur.parentId) : undefined;
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      cur = parent;
    }
    rootOf.set(ws.id, cur);
  }
  return { childrenOf, roots, rootOf };
}

/** Flatten one root's subtree into depth-first rows carrying each node's depth,
 * so children render indented under the workspace that spawned them. Uses an
 * iterative walk (deep trees can't blow the stack) and a visited set (a corrupt
 * cycle can't loop forever). */
function flattenSubtree(
  root: Workspace,
  childrenOf: Map<string, Workspace[]>,
  visited: Set<string>,
): TreeRow[] {
  const rows: TreeRow[] = [];
  const stack: TreeRow[] = [{ ws: root, depth: 0 }];
  while (stack.length) {
    const row = stack.pop()!;
    if (visited.has(row.ws.id)) continue;
    visited.add(row.ws.id);
    rows.push(row);
    const kids = childrenOf.get(row.ws.id) ?? [];
    // Push reversed so children are visited in their natural order.
    for (let i = kids.length - 1; i >= 0; i--) {
      stack.push({ ws: kids[i], depth: row.depth + 1 });
    }
  }
  return rows;
}

/** All descendants of a node in the spawn forest, depth-first. Used to
 * summarize a collapsed orchestrator subtree: how many rows are hidden and
 * whether any of them still demands attention. Guards against corrupt cycles
 * like flattenSubtree does. */
function collectDescendants(id: string, childrenOf: Map<string, Workspace[]>): Workspace[] {
  const out: Workspace[] = [];
  const stack = [...(childrenOf.get(id) ?? [])].reverse();
  const seen = new Set<string>();
  while (stack.length) {
    const w = stack.pop()!;
    if (seen.has(w.id)) continue;
    seen.add(w.id);
    out.push(w);
    // Push reversed so descendants list in their natural sidebar order.
    const kids = childrenOf.get(w.id) ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return out;
}

/** Group git workspaces into repo sections, threaded as spawn trees. Each root
 * is filed under its own `repoPath`; its descendants follow it depth-first in
 * the SAME section, so a child in repo B still appears under its parent in repo
 * A — the spawn relationship wins over repo grouping. Roots whose tree belongs
 * to the Orchestrators section are passed in pre-filtered, so they never appear
 * here — EXCEPT an orchestrator carrying a `repoAssociation`, which the caller
 * deliberately includes so it files under that repo (see `repoSectionKeyOf`). */
function groupRootsByRepo(roots: Workspace[], forest: SpawnForest): Map<string, TreeRow[]> {
  const groups = new Map<string, TreeRow[]>();
  const visited = new Set<string>();
  for (const root of roots) {
    const rows = flattenSubtree(root, forest.childrenOf, visited);
    // `repoSectionKeyOf` is `repoPath` for a git root, but an associated
    // orchestrator has an EMPTY repoPath and files under its `repoAssociation`
    // instead — so the key must come from the helper, not the raw field.
    // (`null` is unreachable here: callers pass only git roots and associated
    // orchestrators, but fall back to repoPath rather than crashing.)
    //
    // The `?? ''` keeps the Map key a real `string`, matching this function's
    // declared return type, so a record that omits `repoPath` groups with the
    // other repo-less rows rather than putting `undefined` in `repoOrder`.
    //
    // Honest scope, because the first version of this comment overstated it:
    // this is DEFENCE IN DEPTH, not the load-bearing #38 fix. Since the four
    // DnD sites route through `shared/dnd-drop-target.ts`, which rejects an
    // `undefined` key explicitly, reverting this line alone no longer
    // reproduces the crash (verified as a surviving mutant — the render site is
    // now correct on its own terms). It is kept because a typed `string[]` that
    // actually contains `undefined` is a trap for every FUTURE consumer of
    // `repoOrder`, not because it is what stops the current crash.
    const key = repoSectionKeyOf(root) ?? root.repoPath ?? '';
    const existing = groups.get(key);
    if (existing) existing.push(...rows);
    else groups.set(key, rows);
  }
  return groups;
}

export function Sidebar({ onNewFromRepo, onNewScratch, onNewOrchestrator }: Props) {
  const {
    workspaces,
    repos,
    activeId,
    stats,
    checks,
    tickets,
    removeTicket,
    spawnFromTicket,
    humanGates,
    tools,
    repoSync,
    setActive,
    archive,
    unarchive,
    setUnread,
    deleteWorkspace,
    deleteWorkspaces,
    importToSandbox,
    ejectFromSandbox,
    createWorkspace,
    removeRepo,
    reorderWorkspaces,
    reorderRepos,
    page,
    setPage,
  } = useStore();
  const [version, setVersion] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);
  // "Fix broken checks" (Orca-style): confirm, then main hands the failing
  // run's pointers to this workspace's agent (live SDK turn / wake).
  const onFixChecks = async (w: Workspace) => {
    const ok = await dialog.confirm({
      title: `CI is failing on ${spaceLabel(w)}`,
      message: "Hand the failing run's logs to this workspace's agent to investigate and fix?",
      confirmLabel: 'Hand to agent',
    });
    if (!ok) return;
    try {
      await window.orchestra.fixChecks(w.id);
    } catch (e) {
      void dialog.error('Could not hand off to the agent', (e as Error).message);
    }
  };
  // Per-repo collapse state, persisted across sessions so a repo the user
  // folded away stays folded next launch.
  const [collapsedRepos, setCollapsedRepos] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('orchestra.collapsedRepos');
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set();
    }
  });
  // The "N other repos" fold (repos with no agent row), persisted; opens by itself when a repo is added, or the new
  // repo would vanish into the fold.
  const [emptyReposOpen, setEmptyReposOpenState] = useState(() => {
    try {
      return localStorage.getItem('orchestra.emptyReposOpen') === '1';
    } catch {
      return false;
    }
  });
  const setEmptyReposOpen = (open: boolean) => {
    setEmptyReposOpenState(open);
    try {
      localStorage.setItem('orchestra.emptyReposOpen', open ? '1' : '0');
    } catch {
      /* persistence is best-effort */
    }
  };
  const repoCountSeen = useRef(repos.length);
  useEffect(() => {
    if (repoCountSeen.current > 0 && repos.length > repoCountSeen.current) setEmptyReposOpenState(true);
    repoCountSeen.current = repos.length;
  }, [repos.length]);
  // Optional-setup status (e.g. Linear API key missing) plus the set of items
  // the user has dismissed. Dismissals persist so a notice the user waved away
  // stays gone across launches — until they fix it (an item that flips to `ok`
  // is dropped from the notice regardless of dismissal).
  const [envStatus, setEnvStatus] = useState<EnvStatusItem[]>([]);
  const [dismissedEnv, setDismissedEnv] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('orchestra.dismissedEnvNotices');
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set();
    }
  });
  // Per-node collapse state, keyed `<repoPath>::<hostKey>` so folding the
  // sandbox node in one repo doesn't fold it in another. Persisted like
  // collapsedRepos. Only ever populated for repos that actually have a remote
  // node (the flat local-only case renders no node headers).
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('orchestra.collapsedHosts');
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set();
    }
  });
  // Selection drives folding (Orca-style): the path root → selected row and the selected row's whole subtree
  // are unfolded, every other spawn subtree folds. A chevron click flips one row until the selection changes.
  // Replaces the persisted per-orchestrator collapse set (`orchestra.collapsedOrchestrators`, no longer read).
  const parentOf = useMemo(() => buildParentOf(workspaces.filter((w) => !w.archived)), [workspaces]);
  const [foldToggles, setFoldToggles] = useState<Set<string>>(() => new Set());
  useEffect(() => setFoldToggles(new Set()), [activeId]);
  const isFolded = (id: string) => isRowFolded(id, activeId, parentOf, foldToggles);
  const [mergedByRun, setMergedByRun] = useState<Record<string, string[]>>({}); // run id → the tickets its Boucle merged
  const [openTickets, setOpenTickets] = useState<Set<string>>(() => new Set()); // merged tickets the human unfolded
  const onMergedTickets = useCallback((wsId: string, tickets: string[]) => setMergedByRun((prev) => ((prev[wsId] ?? []).join() === tickets.join() ? prev : { ...prev, [wsId]: tickets })), []);
  const [soundSettingsOpen, setSoundSettingsOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const density = useSidebarDensity();
  const [busSwitchSettingsOpen, setBusSwitchSettingsOpen] = useState(false);
  const [modelDefaultsOpen, setModelDefaultsOpen] = useState(false);
  const [memoryGuardOpen, setMemoryGuardOpen] = useState(false);
  const [blocHtmlOpen, setBlocHtmlOpen] = useState(false);
  const [vagueSettingsOpen, setVagueSettingsOpen] = useState(false);
  const [accesMobileOpen, setAccesMobileOpen] = useState(false);
  const [slackBotOpen, setSlackBotOpen] = useState(false);
  const [voiceDictOpen, setVoiceDictOpen] = useState(false);
  const setHelpOpen = useStore((s) => s.setHelpOpen);
  const browserSettingsOpen = useStore((s) => s.browserSettingsOpen);
  const setBrowserSettingsOpen = useStore((s) => s.setBrowserSettingsOpen);
  // #257 — read once: the row class below is a plain derivation (the row PARTS subscribe themselves).
  const pauseOverview = useStore((s) => s.pauseOverview);
  const vagueMarks = useStore((s) => s.vagueMarks);
  const [linearSettingsOpen, setLinearSettingsOpen] = useState(false);
  const [accountsSettingsOpen, setAccountsSettingsOpen] = useState(false);
  // #762: `orchestra accounts login <account>` — the host asks this window to open the account's login terminal.
  const [accountLoginRequest, setAccountLoginRequest] = useState<string | null>(null);
  useEffect(
    () =>
      window.orchestra.onAccountLoginRequest((accountId) => {
        followUp('accountLoginStart'); // the command was counted at its CLI dispatch, the terminal it opens is not a second act
        setAccountLoginRequest(accountId);
        setAccountsSettingsOpen(true);
      }),
    [],
  );
  // Header "+ New" menu — the single entry point for creating a session of
  // any kind (repo workspace / scratch / orchestrator). Closes on outside
  // click or Escape.
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  // Row action buttons live in a portal anchored beside the hovered row, not
  // inside it — see RowActionsPopover for why.
  const rowActions = useRowActionsPopover();
  useEffect(() => {
    if (!newMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.('.new-menu')) setNewMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNewMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [newMenuOpen]);
  const [scriptsRepoPath, setScriptsRepoPath] = useState<string | null>(null);
  // Right-clicking a repo's "+" opens a base-branch picker for the new
  // workspace (plain click keeps the one-click default-base flow).
  const [basePicker, setBasePicker] = useState<{
    repoPath: string;
    x: number;
    y: number;
  } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [selectedArchived, setSelectedArchived] = useState<Set<string>>(new Set());
  // Workspaces whose worktree is mid-deletion — drives the per-row spinner and
  // disables that row's buttons until `deleteWorkspace` resolves.
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());
  // Determinate progress for a bulk "Delete N" run: how many of `total` have
  // finished. Null when no bulk delete is in flight.
  const [bulkDelete, setBulkDelete] = useState<{ done: number; total: number } | null>(null);
  // Drag-and-drop reordering state. A workspace drag and a repo-group drag are
  // mutually exclusive — only one of these is ever non-null at a time.
  const [dragWs, setDragWs] = useState<{
    id: string;
    repoPath: string;
    /** Live parent at drag start. Drives the detach affordance: a row with a
     * parent can be dropped on a repo header to pop it back out to a root. */
    parentId?: string;
    /** True when the drag started on a nested (depth > 0) row. Such rows are
     * positioned by the spawn tree, not manual order, so they are re-parent
     * drags only — never reorder drags. */
    nested: boolean;
  } | null>(null);
  // `DropTarget` (shared/dnd-drop-target.ts) rather than an inline object type:
  // the identity comparison against this state is what crashed in #38, and
  // keeping the type and its guards in one shared module is what stops the four
  // DnD sites from drifting apart again.
  const [dropWs, setDropWs] = useState<DropTarget<string>>(null);
  // Re-parent drop target: the id of an orchestrator-capable row the dragged
  // workspace is hovering over, or the repoPath of a repo header hovered as a
  // DETACH target. Kept separate from `dropWs` because a re-parent drop lands
  // ON the row (whole-row highlight) rather than BETWEEN two rows.
  const [attachTo, setAttachTo] = useState<string | null>(null);
  const [detachOver, setDetachOver] = useState<string | null>(null);
  const [dragRepo, setDragRepo] = useState<string | null>(null);
  const [dropRepo, setDropRepo] = useState<DropTarget<string>>(null);

  useEffect(() => {
    void window.orchestra.getAppVersion().then(setVersion);
  }, []);

  const refreshEnvStatus = useCallback(
    () => void window.orchestra.getEnvStatus().then(setEnvStatus).catch(() => {}),
    [],
  );

  // Pull optional-setup status on mount and re-check on a slow cadence — config
  // changes mostly on relaunch (env var) or via the in-app Linear settings
  // (which calls refreshEnvStatus directly), but a periodic re-read is cheap and
  // keeps the notice honest if anything resolves it mid-session.
  useEffect(() => {
    refreshEnvStatus();
    const t = setInterval(refreshEnvStatus, 60_000);
    return () => clearInterval(t);
  }, [refreshEnvStatus]);

  const dismissEnvNotice = (id: string) => {
    setDismissedEnv((prev) => {
      const next = new Set(prev);
      next.add(id);
      try {
        localStorage.setItem('orchestra.dismissedEnvNotices', JSON.stringify(Array.from(next)));
      } catch {
        /* persistence is best-effort */
      }
      return next;
    });
  };

  // Notices to show: not-ok items the user hasn't dismissed. A resolved item
  // never shows (even if previously dismissed); we don't bother un-dismissing
  // it in storage since the `ok` filter already hides it.
  const envNotices = envStatus.filter((it) => !it.ok && !dismissedEnv.has(it.id));

  const clearDnd = () => {
    setDragWs(null);
    setDropWs(null);
    setAttachTo(null);
    setDetachOver(null);
    setDragRepo(null);
    setDropRepo(null);
  };

  // Every descendant of the dragged row, so a re-parent can't create a cycle
  // (dropping a parent onto its own child). Recomputed per drag hover — the
  // subtree is tiny and this only runs while a drag is in flight.
  const isDescendantOfDrag = (candidateId: string): boolean => {
    if (!dragWs) return false;
    if (candidateId === dragWs.id) return true;
    return collectDescendants(dragWs.id, forest.childrenOf).some((d) => d.id === candidateId);
  };

  /** Whether `target` may accept a re-parent drop of the in-flight drag. #439 (ADR 0012): ANY workspace is a valid
   * target — it need not have spawned. Only structure refuses: the dragged row itself, its current
   * parent (a no-op), one of its own descendants (a cycle) and an archived row. */
  const canAttachTo = (target: Workspace): boolean =>
    !!dragWs &&
    target.archived !== true &&
    dragWs.id !== target.id &&
    dragWs.parentId !== target.id &&
    !isDescendantOfDrag(target.id);

  /** Whether the in-flight drag may be REORDERED onto `target`'s row (top-level, same repo, neither side nested). */
  const canReorderOnto = (target: Workspace, targetIsChild: boolean): boolean =>
    !!dragWs && !targetIsChild && !dragWs.nested && dragWs.repoPath === target.repoPath && dragWs.id !== target.id;

  const yFractionOf = (e: React.DragEvent): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    return rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
  };

  // Commit a re-parent: attach the dragged workspace under `parentId`, or
  // detach it to a root when `parentId` is null. `setWorkspaceParent` is owned
  // by a sibling agent's ipc.ts change; this is the agreed call site for it.
  const commitReparent = (parentId: string | null) => {
    const drag = dragWs;
    clearDnd();
    if (!drag) return;
    if ((drag.parentId ?? null) === parentId) return;
    void window.orchestra.setWorkspaceParent(drag.id, parentId).catch((err: unknown) => {
      void dialog.error(
        parentId ? 'Could not attach workspace' : 'Could not detach workspace',
        (err as Error).message,
      );
    });
  };

  // Commit a workspace move: pull the dragged id out of the full ordering and
  // re-insert it before/after the drop target, then persist the new order.
  const commitWsDrop = () => {
    if (!dragWs || !dropWs || dragWs.id === dropWs.key) return clearDnd();
    const ids = workspaces.map((w) => w.id);
    const from = ids.indexOf(dragWs.id);
    if (from < 0) return clearDnd();
    ids.splice(from, 1);
    let to = ids.indexOf(dropWs.key);
    if (to < 0) return clearDnd();
    if (dropWs.pos === 'after') to += 1;
    ids.splice(to, 0, dragWs.id);
    void reorderWorkspaces(ids);
    clearDnd();
  };

  const commitRepoDrop = () => {
    if (!dragRepo || !dropRepo || dragRepo === dropRepo.key) return clearDnd();
    const paths = repos.map((r) => r.path);
    const from = paths.indexOf(dragRepo);
    if (from < 0) return clearDnd();
    paths.splice(from, 1);
    let to = paths.indexOf(dropRepo.key);
    if (to < 0) return clearDnd();
    if (dropRepo.pos === 'after') to += 1;
    paths.splice(to, 0, dragRepo);
    void reorderRepos(paths);
    clearDnd();
  };

  const toggleRepoCollapsed = (repoPath: string) => {
    setCollapsedRepos((prev) => {
      const next = new Set(prev);
      if (next.has(repoPath)) next.delete(repoPath);
      else next.add(repoPath);
      try {
        localStorage.setItem('orchestra.collapsedRepos', JSON.stringify(Array.from(next)));
      } catch {
        /* persistence is best-effort — ignore quota/serialization failures */
      }
      return next;
    });
  };

  const toggleHostCollapsed = (hostId: string) => {
    setCollapsedHosts((prev) => {
      const next = new Set(prev);
      if (next.has(hostId)) next.delete(hostId);
      else next.add(hostId);
      try {
        localStorage.setItem('orchestra.collapsedHosts', JSON.stringify(Array.from(next)));
      } catch {
        /* best-effort */
      }
      return next;
    });
  };

  const toggleOrchCollapsed = (wsId: string) => {
    setFoldToggles((prev) => {
      const next = new Set(prev);
      if (next.has(wsId)) next.delete(wsId);
      else next.add(wsId);
      return next;
    });
  };

  const dropPosFromEvent = (e: React.DragEvent): 'before' | 'after' => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
  };

  const startRename = (e: React.MouseEvent, ws: Workspace) => {
    e.stopPropagation();
    setRenamingId(ws.id);
    setRenameDraft(spaceLabel(ws));
  };

  const commitRename = async (ws: Workspace) => {
    const next = renameDraft.trim();
    setRenamingId(null);
    if (!next || next === spaceLabel(ws)) return;
    try {
      await window.orchestra.setSpaceName(ws.id, next);
    } catch (err) {
      alert(`Could not rename: ${(err as Error).message}`);
    }
  };

  // The whole workspace-tree derivation (filter → spawn forest → orchestrator
  // trees → scratch list) is a pure function of `workspaces`, but the Sidebar
  // re-renders on every `agent:tool` / stats / prs tick (it shows per-row tool
  // labels and badges) — none of which change `workspaces`. Memoizing on
  // `workspaces` identity skips rebuilding three Maps and walking the forest on
  // each of those high-frequency ticks; it only recomputes when the workspace
  // set actually changes.
  // Only NOT-yet-started tickets form the queue. A ticket carrying a live
  // `workspaceId` has graduated — its work is already visible as a workspace
  // row with the branch-derived badge, so listing it here too would show the
  // same issue twice. The workspace must still EXIST: main clears a dangling
  // pointer on its next refresh, but re-checking here means a just-deleted
  // workspace brings its ticket back into the queue immediately.
  const queuedTickets = useMemo(
    () => selectQueuedTickets(tickets, workspaces.map((w) => w.id)),
    [tickets, workspaces],
  );

  const onSpawnFromTicket = useCallback(
    (ticket: PinnedTicket) => {
      // Mirrors TicketRow's own resolution, which is what decides whether the
      // button is enabled at all.
      const repoPath = ticket.repoPath ?? (repos.length === 1 ? repos[0].path : undefined);
      if (!repoPath) return;
      // Main owns the authoritative state and re-broadcasts. A failed START (#227) leaves a kept, stopped child (the ticket graduates to
      // it): say WHY instead of swallowing the rejection, or the click reads as a silent no-op.
      void spawnFromTicket(ticket.identifier, repoPath).catch((e) => {
        void dialog.error(`Could not start ${ticket.identifier}`, (e as Error).message);
      });
    },
    [repos, spawnFromTicket],
  );

  const {
    active,
    archived,
    forest,
    orchestratorTrees,
    scratchTrees,
    associatedOrchestratorRoots,
  } = useMemo(() => {
    const active = workspaces.filter((w) => !w.archived);
    const archived = workspaces.filter((w) => w.archived);
    // The spawn forest links every active workspace to the one that spawned it.
    // Section membership is decided by a workspace's ROOT ancestor, so an agent
    // spawned by an orchestrator nests under that orchestrator even if the agent
    // itself is a git worktree in some repo.
    const forest = buildSpawnForest(active);
    // Orchestrator sessions and everything they (transitively) spawned, threaded
    // into trees and pinned at the very top.
    // An orchestrator carrying a `repoAssociation` is filed into that repo's
    // section instead (with its whole subtree), so it is split out here rather
    // than pinned. `partitionOrchestratorRoots` returns two complementary
    // lists, which is what guarantees each root renders in exactly one section
    // — no double-render, no vanishing row.
    const { pinned: pinnedOrchestratorRoots, inRepoSections: associatedOrchestratorRoots } =
      partitionOrchestratorRoots(forest.roots.filter((w) => w.kind === 'orchestrator')); // run-position: non-run — sidebar section placement of the repo-less kind
    const orchestratorTrees = pinnedOrchestratorRoots.map((root) => ({
      root,
      rows: flattenSubtree(root, forest.childrenOf, new Set<string>()),
    }));
    // Plain scratch ROOTS — their own pinned group below the orchestrators,
    // threaded into spawn trees exactly like orchestrators. A workspace spawned
    // FROM a scratch session (git worktree or nested scratch) has a live parent,
    // so it is neither a forest root (repo sections only surface roots) nor a
    // scratch root — it renders here, nested under the scratch that spawned it.
    const scratchRoots = forest.roots.filter((w) => w.kind === 'scratch');
    const scratchTrees = scratchRoots.map((root) => ({
      root,
      rows: flattenSubtree(root, forest.childrenOf, new Set<string>()),
    }));
    return {
      active,
      archived,
      forest,
      orchestratorTrees,
      scratchTrees,
      associatedOrchestratorRoots,
    };
  }, [workspaces]);

  const allArchivedSelected =
    archived.length > 0 && archived.every((w) => selectedArchived.has(w.id));
  const someArchivedSelected = selectedArchived.size > 0 && !allArchivedSelected;

  // Reset selection when the section is collapsed.
  useEffect(() => {
    if (!archivedOpen) setSelectedArchived(new Set());
  }, [archivedOpen]);

  const toggleArchivedSelection = (id: string) => {
    setSelectedArchived((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllArchived = () => {
    setSelectedArchived(allArchivedSelected ? new Set() : new Set(archived.map((w) => w.id)));
  };

  const markDeleting = (id: string, on: boolean) =>
    setDeletingIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const onDeleteSelectedArchived = async () => {
    const ids = archived.filter((w) => selectedArchived.has(w.id)).map((w) => w.id);
    if (ids.length === 0) return;
    const ok = await dialog.confirm({
      title: ids.length === 1 ? 'Delete workspace' : 'Delete archived workspaces',
      message:
        ids.length === 1
          ? 'Delete the selected workspace permanently?'
          : `Delete ${ids.length} archived workspaces permanently?`,
      detail:
        ids.length === 1
          ? 'This removes the git worktree from disk.'
          : 'This removes all selected git worktrees from disk.',
      tone: 'danger',
      confirmLabel: ids.length === 1 ? 'Delete' : `Delete ${ids.length}`,
    });
    if (!ok) return;
    setSelectedArchived(new Set());
    // One main-process call reaps every worktree (sequentially, so disk I/O
    // stays gentle) then drops all records in a single store write + a single
    // renderer prune — versus the old loop that paid a full store.json rewrite
    // and two re-renders per workspace, which jammed the app when clearing
    // dozens. The bar advances off main's per-worktree progress ticks.
    setBulkDelete({ done: 0, total: ids.length });
    ids.forEach((id) => markDeleting(id, true));
    const off = window.orchestra.onWorkspacesDeleteProgress((done, total) => {
      setBulkDelete({ done, total });
    });
    try {
      await deleteWorkspaces(ids);
    } catch (err) {
      void dialog.error('Could not delete workspaces', (err as Error).message);
    } finally {
      off();
      ids.forEach((id) => markDeleting(id, false));
      setBulkDelete(null);
    }
  };

  const onArchive = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    try {
      await archive(id);
    } catch (err) {
      void dialog.error('Could not archive workspace', (err as Error).message);
    }
  };

  const onToggleUnread = (e: React.MouseEvent, w: Workspace) => {
    e.stopPropagation();
    void setUnread(w.id, !w.markedUnread);
  };

  const onUnarchive = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    try {
      await unarchive(id);
    } catch (err) {
      void dialog.error('Could not restore workspace', (err as Error).message);
    }
  };

  const onImportToSandbox = async (e: React.MouseEvent, id: string, name: string) => {
    e.stopPropagation();
    const endpoint = await dialog.prompt({
      title: 'Import to sandbox',
      message: `Move "${name}" into an always-on sandbox?`,
      detail:
        `The checkout (including uncommitted changes) is shipped to the sandbox container, and the local worktree is retired. Sandbox agents are paused pending ${SANDBOX_PAUSED_TICKET}, so its agent cannot start there until then.`,
      placeholder: 'ws://sandbox-host:8787',
      initialValue: localStorage.getItem('orchestra.lastSandboxEndpoint') ?? '',
      confirmLabel: 'Import',
    });
    if (!endpoint) return;
    markDeleting(id, true); // reuse the row spinner while the payload ships
    try {
      await importToSandbox(id, endpoint);
      localStorage.setItem('orchestra.lastSandboxEndpoint', endpoint);
    } catch (err) {
      void dialog.error('Could not import to sandbox', (err as Error).message);
    } finally {
      markDeleting(id, false);
    }
  };

  const onEjectFromSandbox = async (e: React.MouseEvent, id: string, name: string) => {
    e.stopPropagation();
    const ok = await dialog.confirm({
      title: 'Return to this machine',
      message: `Move "${name}" back from its sandbox?`,
      detail:
        'A live export (history + uncommitted changes) is pulled from the container — and saved as a backup — then the workspace becomes a local worktree again. The container keeps its copy but its agent is stopped.',
      confirmLabel: 'Return here',
    });
    if (!ok) return;
    markDeleting(id, true);
    try {
      await ejectFromSandbox(id);
    } catch (err) {
      void dialog.error('Could not return workspace from sandbox', (err as Error).message);
    } finally {
      markDeleting(id, false);
    }
  };

  const onDelete = async (e: React.MouseEvent, id: string, name: string) => {
    e.stopPropagation();
    const ok = await dialog.confirm({
      title: 'Delete workspace',
      message: `Delete "${name}" permanently?`,
      detail: 'This removes the git worktree from disk.',
      tone: 'danger',
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    markDeleting(id, true);
    try {
      await deleteWorkspace(id);
    } catch (err) {
      void dialog.error('Could not delete workspace', (err as Error).message);
    } finally {
      markDeleting(id, false);
    }
  };

  const onDeleteScratch = async (e: React.MouseEvent, id: string, label: string) => {
    e.stopPropagation();
    const ok = await dialog.confirm({
      title: 'Delete scratch session',
      message: `Delete scratch session "${label}"?`,
      detail: 'This removes its working directory and conversation from disk. Scratch sessions are not tracked by git, so this cannot be undone.',
      tone: 'danger',
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    markDeleting(id, true);
    try {
      await deleteWorkspace(id);
    } catch (err) {
      void dialog.error('Could not delete scratch session', (err as Error).message);
    } finally {
      markDeleting(id, false);
    }
  };

  const onAddToRepo = async (e: React.MouseEvent, repoPath: string) => {
    e.stopPropagation();
    try {
      await createWorkspace({ repoPath });
    } catch (err) {
      void dialog.error('Could not create workspace', (err as Error).message);
    }
  };

  // Lives in the repo's gear modal (RepoScriptsModal danger zone), not inline
  // in the header — destructive actions don't sit between routine ones.
  // Returns whether the repo was actually removed so the modal knows to close.
  const onRemoveRepo = async (repoPath: string): Promise<boolean> => {
    const name = repoLabel(repoPath);
    const ok = await dialog.confirm({
      title: 'Remove repo',
      message: `Remove "${name}" from Orchestra?`,
      detail: 'This only un-maps the repo from Orchestra — your git repository on disk is left untouched.',
      tone: 'danger',
      confirmLabel: 'Remove',
    });
    if (!ok) return false;
    try {
      await removeRepo(repoPath);
      return true;
    } catch (err) {
      void dialog.error('Could not remove repo', (err as Error).message);
      return false;
    }
  };

  // Repo sections are built from git-worktree ROOTS only. A git workspace that
  // was spawned by an orchestrator has a live parent, so it isn't a root here —
  // it surfaces inside that orchestrator's tree instead (spawn beats repo). Its
  // subtree, flattened by groupRootsByRepo, still nests any further children.
  //
  // An OPS WORKTREE (kind 'worktree' that owns a run) stays right here, in
  // its own repo section: `isScratchLike` is false for it, so it lands in
  // `repoRoots` as an ordinary root and keeps its repo grouping, branch, diff
  // pills and reorder handle. Only `kind === 'orchestrator'` moves to the
  // pinned Orchestrators section — which is why section assignment must ask
  // `isScratchLike` (a GIT question) and never `coordinates` (a TREE
  // question). An orchestrator with a `repoAssociation` is the one exception:
  // it is filed back into a repo section by explicit user request, but purely
  // for DISPLAY — it stays repo-less (`repoPath` empty, no diff/merge/PR), so
  // that is still not a git question. Its children arrive via groupRootsByRepo's flattenSubtree and
  // render indented beneath it, exactly like an orchestrator's subtree; because
  // a child is never a forest root, it cannot also appear in its own repo
  // section, so nothing double-renders.
  const { activeGroups, repoOrder } = useMemo(() => {
    // Git roots, PLUS any orchestrator the user has filed under a repo via
    // `repoAssociation` (those were excluded from the pinned section above, so
    // each still renders exactly once). The orchestrator keeps its own row
    // chrome; its children arrive through flattenSubtree and nest beneath it
    // exactly as they do in the pinned section.
    // `kind === 'orchestrator'` is excluded here and routed EXCLUSIVELY through
    // `associatedOrchestratorRoots` (which covers both an adopted `repoPath` and
    // a display-only `repoAssociation`). Without that exclusion a repo-owning
    // coordinator satisfies BOTH lists — `!isScratchLike` is now true for it —
    // and the row renders twice. Keeping all orchestrator routing on one side of
    // the split is what makes the two lists provably complementary.
    const repoRoots = [
      ...forest.roots.filter((w) => !isScratchLike(w) && w.kind !== 'orchestrator'), // run-position: non-run — sidebar section placement
      ...associatedOrchestratorRoots,
    ];
    const activeGroups = groupRootsByRepo(repoRoots, forest);
    // Every registered repo, plus any orphan repoPaths that still have
    // workspaces (e.g. the repo entry was removed but workspaces remain). A repo
    // with no row stays reachable, with its "+", in the "N other repos" fold.
    const repoOrder: string[] = [
      ...repos.map((r) => r.path),
      ...Array.from(activeGroups.keys()).filter((p) => !repos.some((r) => r.path === p)),
    ];
    return { activeGroups, repoOrder };
  }, [forest, repos, associatedOrchestratorRoots]);

  const repoLabel = (repoPath: string) => {
    const repo = repos.find((r) => r.path === repoPath);
    if (repo) return repo.name;
    // A workspace whose record carries no usable `repoPath` groups under the
    // empty key (see `groupRootsByRepo` — #38). Name that section rather than
    // rendering a blank header: the row is real and must stay reachable, but a
    // nameless section reads as a rendering glitch. This is the malformed-record
    // case only; every well-formed store resolves a name above.
    if (!repoPath) return 'No repo';
    const segments = repoPath.split('/').filter(Boolean);
    return segments[segments.length - 1] ?? repoPath;
  };

  const repoRemoteUrl = (repoPath: string): string | undefined => {
    return repos.find((r) => r.path === repoPath)?.remoteUrl;
  };

  /** Rows for the pinned spawn-tree sections (Orchestrators, Scratch): each
   * root's subtree depth-first, children indented under their spawner, with
   * collapse, status dot, rename, badges, and archive/delete — identical row
   * chrome for both sections, only the hover-title wording differs. */
  // Rows hidden by a fold stay MOUNTED (collapsed by CSS) so folding animates; `inert` keeps them out of
  // focus/AT. Every row of the selected row's tree is marked so SelectionFrame wraps root + children as one.
  // Ticket groups: a header above the agents of one ticket (two or more, or merged); a merged one folds to its header.
  const ticketOf = new Map<string, { group: TicketGroup; headed: boolean; merged: boolean; open: boolean; first: boolean }>();
  const mergedRows = new Set<string>();
  for (const [parentId, kids] of forest.childrenOf) {
    for (const group of ticketGroups(kids)) {
      const merged = mergedByRun[parentId]?.includes(group.ticket) ?? false;
      const open = openTickets.has(`${parentId} ${group.ticket}`) || (!!activeId && group.ids.includes(activeId));
      group.ids.forEach((id, i) => ticketOf.set(id, { group, headed: merged || group.ids.length > 1, merged, open, first: i === 0 }));
      if (merged && !open) for (const id of group.ids) [id, ...collectDescendants(id, forest.childrenOf).map((d) => d.id)].forEach((x) => mergedRows.add(x));
    }
  }
  const foldedByTree = new Set<string>(); // the fold walks' own rows: a header goes with them, not with a merged fold
  const foldedRows = new Set<string>(mergedRows); // filled by the fold walks below, read by rowTreeClass
  const ticketHeader = (w: Workspace, depth: number) => {
    const t = ticketOf.get(w.id);
    if (!t?.first || !t.headed || foldedByTree.has(w.id)) return null;
    const key = `${w.parentId} ${t.group.ticket}`;
    return (
      <TicketHeader group={t.group} depth={depth} merged={t.merged} open={t.open} inTree={selTreeHasKids && forest.rootOf.get(w.id)?.id === selRoot}
        onToggle={() => setOpenTickets((prev) => { const next = new Set(prev); if (!next.delete(key)) next.add(key); return next; })} />
    );
  };
  const selRoot = activeId ? (forest.rootOf.get(activeId)?.id ?? null) : null;
  const selTreeHasKids = !!selRoot && (forest.childrenOf.get(selRoot)?.length ?? 0) > 0;
  const rowTreeClass = (id: string) =>
    (foldedRows.has(id) ? ' ws-folded' : '') +
    (ticketOf.has(id) && !ticketOf.get(id)!.headed ? ' ticket-alone' : '') +
    (selTreeHasKids && forest.rootOf.get(id)?.id === selRoot ? ' ws-in-selected-tree' : '');
  const repoPaths = repos.map((r) => r.path);
  const { shown: shownRepos, empty: emptyRepoPaths } = splitEmptyRepos(repoOrder, (p) => activeGroups.get(p)?.length ?? 0);
  const renderSpawnTreeRows = (
    trees: { root: Workspace; rows: TreeRow[] }[],
    variant: 'orchestrator' | 'scratch', // run-position: non-run — section variant
  ) =>
    // Each tree gets its OWN wrapper rather than flat-mapping every row into
    // one undifferentiated list, so consecutive trees can be separated (see
    // `.ws-tree + .ws-tree` in styles.css). Without it there is no element
    // boundary to hang a gap on, and one orchestrator's last child runs
    // straight into the next orchestrator's root row.
    trees.map(({ root, rows }) => {
      const rootNoun = variant === 'orchestrator' ? 'orchestrator' : 'scratch session'; // run-position: non-run — section variant label
      // Rows are depth-first, so a collapsed node hides every deeper
      // row that follows it until the walk climbs back to its depth.
      const visibleRows: TreeRow[] = [];
      let skipBelow: number | null = null;
      for (const row of rows) {
        if (skipBelow !== null && row.depth > skipBelow) {
          foldedRows.add(row.ws.id);
          foldedByTree.add(row.ws.id);
          visibleRows.push(row);
          continue;
        }
        skipBelow = null;
        visibleRows.push(row);
        if (isFolded(row.ws.id)) skipBelow = row.depth;
      }
      return (
        <div className="ws-tree" key={root.id}>
          {visibleRows.map(({ ws: w, depth }) => {
        const isDeleting = deletingIds.has(w.id);
        const isChild = depth > 0;
        const collapsible = (forest.childrenOf.get(w.id)?.length ?? 0) > 0;
        const isCollapsed = collapsible && isFolded(w.id);
        const hidden = isCollapsed ? collectDescendants(w.id, forest.childrenOf) : [];
        // Coordinator rollup: an idle/asleep lead shows its subtree's most urgent state (a child's unseen-done is
        // not a notification, so a child's autoUnread never counts — see notify-scope.ts).
        const rolled = collapsible
          ? rollupStatus({ status: w.status, autoUnread: depth === 0 && w.autoUnread }, collectDescendants(w.id, forest.childrenOf))
          : null;
        // The root is scratch-like (deletable, no git); a child can be a real
        // git worktree (archivable) or a nested scratch/orchestrator. Show the
        // repo it lives in for git kids.
        const childIsGit = isChild && !isScratchLike(w);
        return (
          <Fragment key={w.id}>
          {ticketHeader(w, depth)}
          <div
            inert={foldedRows.has(w.id)}
            className={`ws-item ${activeId === w.id ? 'active' : ''}${rowTreeClass(w.id)}${isChild ? ' ws-child' : ''}${isDeleting ? ' deleting' : ''}${w.markedUnread ? ' unread' : ''}${pauseDimClass(pauseOverview, w.id)}${vagueDimClass(vagueMarks, w.id)}${dragWs?.id === w.id ? ' dragging' : attachTo === w.id ? ' attach-target' : ''}`}
            style={isChild ? ({ '--ws-depth': depth } as React.CSSProperties) : undefined}
            onClick={() => setActive(w.id)}
            // Actions float OUTSIDE the sidebar, anchored to this row — see
            // RowActionsPopover. Measured on enter so the popover tracks the
            // row's real position (rows move as subtrees fold).
            onMouseEnter={(e) => {
              if (isDeleting) return;
              const r = e.currentTarget.getBoundingClientRect();
              rowActions.show({
                key: w.id,
                rect: { top: r.top, bottom: r.bottom, right: r.right },
                content: (
                  <>
                    <UnreadToggle w={w} onToggle={onToggleUnread} />
                    <NoAgentRestart w={w} onDone={rowActions.hideNow} />
                    <PauseRowActions wsId={w.id} rect={{ top: r.top, bottom: r.bottom, right: r.right }} />
                    {childIsGit ? (
                      <button
                        className="ws-icon-btn"
                        title="Archive workspace"
                        aria-label={`Archive workspace ${w.name}`}
                        onClick={(e2) => { rowActions.hideNow(); onArchive(e2, w.id); }}
                      >
                        <ArchiveIcon />
                      </button>
                    ) : (
                      <button
                        className="ws-icon-btn danger"
                        title={depth === 0 ? `Delete ${rootNoun}` : 'Delete session'}
                        aria-label={`Delete ${spaceLabel(w)}`}
                        onClick={(e2) => { rowActions.hideNow(); onDeleteScratch(e2, w.id, spaceLabel(w)); }}
                      >
                        <TrashIcon />
                      </button>
                    )}
                  </>
                ),
              });
            }}
            onMouseLeave={rowActions.scheduleHide}
            // Rows in the pinned sections are re-parent drag sources and (#439) re-parent DROP TARGETS
            // whatever they are. They are never reorder targets — the spawn tree owns their order.
            draggable={renamingId !== w.id && !isDeleting}
            onDragStart={(e) => {
              if ((e.target as HTMLElement).closest('button, input')) {
                e.preventDefault();
                return;
              }
              e.stopPropagation();
              setDragRepo(null);
              setDragWs({ id: w.id, repoPath: w.repoPath, parentId: w.parentId, nested: isChild });
              e.dataTransfer.effectAllowed = 'move';
              try {
                e.dataTransfer.setData('text/plain', w.id);
              } catch {
                /* some platforms reject setData — drag still works */
              }
            }}
            onDragOver={(e) => {
              if (!canAttachTo(w)) return;
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = 'move';
              setDropWs(null);
              setAttachTo((prev) => (prev === w.id ? prev : w.id));
            }}
            onDrop={(e) => {
              if (attachTo !== w.id) return;
              e.preventDefault();
              e.stopPropagation();
              commitReparent(w.id);
            }}
            onDragEnd={clearDnd}
          >
            {/* No left caret and no `╰─` connector: the collapse chevron now
                lives at the ROW'S RIGHT EDGE (below), so nesting is carried by
                indent alone and every row's glyph starts at the same x. A left
                caret had to reserve its width on every row including leaves,
                which pushed children's content right for no reason. */}
            <PauseAwareGlyph wsId={w.id}>
            <WorkspaceStatusGlyph
              status={(rolled?.status ?? w.status) as WorkspaceStatus}
              hibernated={!rolled && w.hibernatedAt !== undefined}
              unread={!!w.markedUnread}
              autoUnread={!isChild && !!w.autoUnread}
              looping={!!w.loopingSince}
              stopReason={!rolled && isActionableStopReason(w.lastStopReason) ? w.lastStopReason : undefined}
              title={rolled ? rollupTitle(statusGlyphTitle(w, tools[w.id]), rolled) : statusGlyphTitle(w, tools[w.id])}
              size={isChild ? 'sm' : undefined}
              neverRan={isChild && !w.lastTurnStartAt}
            />
            </PauseAwareGlyph>
            <div className="ws-body">
              <div className="ws-name-row ws-name-row-login">
                {renamingId === w.id ? (
                  <input
                    className="ws-name-input"
                    autoFocus
                    value={renameDraft}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={() => commitRename(w)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename(w);
                      else if (e.key === 'Escape') setRenamingId(null);
                    }}
                  />
                ) : (
                  <div
                    className="ws-name ws-name-tight"
                    title={withStatusNote(
                      withExLabel(
                        depth === 0
                          ? variant === 'orchestrator' // run-position: non-run — section variant
                            ? `${nameTip(w)} — orchestrator · double-click to rename`
                            : `${nameTip(w)} — scratch session (not tracked by git) · double-click to rename`
                          : `${nameTip(w)} — spawned by this ${rootNoun} · double-click to rename`,
                        w.formerBranch,
                      ),
                      w,
                    )}
                    onDoubleClick={(e) => startRename(e, w)}
                  >
                    <SpaceName w={w} group={ticketOf.get(w.id)?.headed ? ticketOf.get(w.id)!.group : undefined} />
                  </div>
                )}
                {childIsGit && <RepoChip label={repoLabel(w.repoPath)} color={repoColor(w.repoPath, repoPaths)} />}
                {isCollapsed && (
                  <span
                    className="ws-hidden-count"
                    title={`${hidden.length} hidden agent${hidden.length === 1 ? '' : 's'}: ${hidden
                      .map((h) => (h.markedUnread ? `${spaceLabel(h)} (unread)` : spaceLabel(h)))
                      .join(', ')}`}
                  >
                    <HiddenAgentsDots hidden={hidden} />
                  </span>
                )}
                {/* Badges stay ON the name line. They used to sit in a
                    `.ws-pills` strip whose `flex-basis:100%` forced a second
                    line in the wrapping row, doubling every git child's height.
                    The repo tag is dropped here (under a pinned tree the repo
                    is already implied); it is kept in the repo sections, where
                    it marks a genuinely cross-repo child. */}
                {/* PR / Linear / agent-count badges are deliberately not
                    shown on rows (UI clutter, user ask 2026-10-26); the link
                    data still lives in the store for the toolbar. */}
                {childIsGit && (
                  <span className="ws-pills mini">
                    <CiBadge checks={checks[w.id]} onFix={() => onFixChecks(w)} />
                  </span>
                )}
                <PauseRowBadge wsId={w.id} />
                <VagueRowBadge wsId={w.id} />
                {isCollapsed && <VagueFoldHint hidden={hidden} />}
                {/* #88 — "N deliveries waiting, no turn started in X". Renders
                    null unless this workspace is actually stalled, so it costs
                    nothing on the ordinary row. */}
                <QueueStallBadge w={w} />
                <BootStallBadge workspaceId={w.id} />
                <BackgroundScriptsCount wsId={w.id} />
                      <WorkspaceContextBadge workspaceId={w.id} />
                {/* Login is omitted when it just repeats the parent's — see
                    WorkspaceRowAccountBadge. Root rows always show theirs. */}
                <WorkspaceRowAccountBadge workspaceId={w.id} parentId={w.parentId} />
                <ProtoRowRight w={w} slot="end" headed={ticketOf.get(w.id)?.headed} />
              </div>
              <ProtoRowRight w={w} slot="below" headed={ticketOf.get(w.id)?.headed} />
              {/* Title-only row: the status note moved into the name tooltip; a fleet-pause note still gets a line. */}
              <PauseRowNote wsId={w.id}>{null}</PauseRowNote>
              <VagueRowNote wsId={w.id} />
              <BouclePhaseNote w={w} onMerged={onMergedTickets} />
            </div>
            {/* Collapse control, right-aligned. It sits OUTSIDE
                `.ws-row-actions` (which is absolutely positioned and only
                appears on hover) so it stays visible at rest; the actions strip
                is offset to clear it — see `.ws-item:has(.ws-chevron)` in
                styles.css. Rendered only when there is something to collapse,
                which is exactly why moving it here reclaims space on leaf rows. */}
            {collapsible && (
              <button
                className="ws-chevron"
                aria-expanded={!isCollapsed}
                aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} agents spawned by ${spaceLabel(w)}`}
                title={
                  isCollapsed
                    ? `Show ${hidden.length} spawned agent${hidden.length === 1 ? '' : 's'}`
                    : 'Hide spawned agents'
                }
                onClick={(e) => {
                  e.stopPropagation();
                  toggleOrchCollapsed(w.id);
                }}
              >
                <ChevronIcon open={!isCollapsed} />
              </button>
            )}
            {isDeleting && (
              <span className="ws-spinner" title="Removing…" aria-label="Removing" role="status" />
            )}
            <PauseRowBar wsId={w.id} />
          </div>
          </Fragment>
        );
          })}
        </div>
      );
    });

  return (
    <aside className="sidebar" style={densityVars(density) as React.CSSProperties}>
      <div className="sidebar-header">
        <h1>Orchestra</h1>
        <div className="sidebar-header-actions">
          <InboxBell />
          <button
            className="header-icon-btn"
            onClick={() => setHelpOpen(true)}
            title="Help — what Orchestra can do"
            aria-label="Help — feature guide"
          >
            <HelpIcon />
          </button>
          <button
            className="header-icon-btn header-text-icon"
            onClick={() => setAppearanceOpen(true)}
            title="Sidebar appearance — text size, row height, gap"
            aria-label="Sidebar appearance"
            data-density-open
          >
            Aa
          </button>
          <button
            className="header-icon-btn"
            onClick={() => setSoundSettingsOpen(true)}
            title="Notification sound settings"
            aria-label="Notification sound settings"
          >
            <BellIcon />
          </button>
          <button
            className="header-icon-btn"
            onClick={() => setModelDefaultsOpen(true)}
            title="Default models & effort — for new workspaces and spawned agents"
            aria-label="Default model and effort settings"
          >
            <ChipIcon />
          </button>
          {/* Memory guard (#285, mockup A): thresholds + live available memory + the Admission/fast-Veille toggle. LIVE, not frozen per run. */}
          <button
            className="header-icon-btn"
            onClick={() => setMemoryGuardOpen(true)}
            title="Memory guard — thresholds that hold fleet starts and pause fleets under low memory"
            aria-label="Memory guard settings"
          >
            <MemoryIcon />
          </button>
          {/* Bloc HTML (#418, ADR 0011): one switch — tells every session the surface exists AND allows the rendering. */}
          <button
            className="header-icon-btn"
            onClick={() => setBlocHtmlOpen(true)}
            title="Bloc HTML — let agents render HTML inside their replies"
            aria-label="Bloc HTML settings"
            data-bloc-html-open
          >
            <BlocHtmlIcon />
          </button>
          {/* Vague endormie (#429): the two delays — asleep after, tell the human after the coordinator's Relance. Live, no restart. */}
          <button
            className="header-icon-btn header-text-icon"
            onClick={() => setVagueSettingsOpen(true)}
            title="Vague endormie — délais avant « endormie » et avant de vous prévenir"
            aria-label="Réglages de la vague endormie"
            data-vague-open
          >
            ☾
          </button>
          {/* Settings > Browser (#400, ADR 0010): the profils navigateur — named persistent sign-ins a workspace's panel can carry. */}
          <button
            className="header-icon-btn"
            onClick={() => setBrowserSettingsOpen(true)}
            title="Browser profiles — named, persistent sign-ins for a workspace's browser panel"
            aria-label="Browser profile settings"
            data-bp-open
          >
            <GlobeIcon />
          </button>
          {/* Accès mobile (#334, ADR 0006): the phone server process — off by default, tailnet identity + token. */}
          <button
            className="header-icon-btn"
            onClick={() => setAccesMobileOpen(true)}
            title="Accès mobile — talk to your workspaces from your phone"
            aria-label="Accès mobile settings"
            data-am-open
          >
            <PhoneIcon />
          </button>
          {/* Bot slack (#813, ADR 0015): a mention in a Slack thread starts a workspace here — off by default, owner-only. */}
          <button
            className="header-icon-btn"
            onClick={() => setSlackBotOpen(true)}
            title="Bot Slack — mention your bot in a thread to start a workspace here"
            aria-label="Bot Slack settings"
            data-sb-open
          >
            <SlackIcon />
          </button>
          {/* Fleet-bus mechanism switches (#118). The SETTINGS write lives here,
              never in the bus pane — the pane is read-only in v1. */}
          <button
            className="header-icon-btn"
            onClick={() => setBusSwitchSettingsOpen(true)}
            title="Fleet bus mechanisms — one switch per mechanism, frozen per run"
            aria-label="Fleet bus mechanism switches"
          >
            <BusIcon size={16} />
          </button>
          <button
            className="header-icon-btn"
            onClick={() => setVoiceDictOpen(true)}
            title="Voice dictionary — words dictation should spell your way"
            aria-label="Voice dictionary settings"
          >
            {/* microphone glyph: the speaker dictionary used by dictation */}
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" />
              <path d="M5 11a7 7 0 0 0 14 0" />
              <line x1="12" y1="18" x2="12" y2="21" />
            </svg>
          </button>
          <button
            className="header-icon-btn"
            onClick={() => setAccountsSettingsOpen(true)}
            title="Claude accounts — usage badges per workspace"
            aria-label="Claude accounts settings"
          >
            <UsersIcon />
          </button>
          <div className="new-menu">
            <button
              className="new-menu-btn"
              onClick={() => setNewMenuOpen((v) => !v)}
              title="New session — workspace, scratch, or orchestrator"
              aria-label="New session"
              aria-haspopup="menu"
              aria-expanded={newMenuOpen}
            >
              <span className="new-menu-plus" aria-hidden="true">+</span>
              <span>New</span>
            </button>
            {newMenuOpen && (
              <div className="new-menu-popover" role="menu" aria-label="New session">
                <button
                  role="menuitem"
                  className="new-menu-item"
                  onClick={() => {
                    setNewMenuOpen(false);
                    onNewFromRepo();
                  }}
                >
                  <span className="new-menu-item-icon repo" aria-hidden="true">
                    <FolderPlusIcon />
                  </span>
                  <span className="new-menu-item-body">
                    <span className="new-menu-item-title">Workspace</span>
                    <span className="new-menu-item-sub">agent on its own branch of a git repo</span>
                  </span>
                </button>
                <button
                  role="menuitem"
                  className="new-menu-item"
                  onClick={() => {
                    setNewMenuOpen(false);
                    onNewScratch();
                  }}
                >
                  <span className="new-menu-item-icon scratch" aria-hidden="true">
                    <ZapIcon />
                  </span>
                  <span className="new-menu-item-body">
                    <span className="new-menu-item-title">Scratch session</span>
                    <span className="new-menu-item-sub">throwaway, no git repo needed</span>
                  </span>
                </button>
                <button
                  role="menuitem"
                  className="new-menu-item"
                  onClick={() => {
                    setNewMenuOpen(false);
                    onNewOrchestrator();
                  }}
                >
                  <span className="new-menu-item-icon orchestrator" aria-hidden="true">
                    <OrchestratorIcon />
                  </span>
                  <span className="new-menu-item-body">
                    <span className="new-menu-item-title">Orchestrator</span>
                    <span className="new-menu-item-sub">delegates work to agents it spawns</span>
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      {/* Scrolling moves every row, so a popover anchored to a measured rect
          would float over unrelated content. Drop it immediately rather than
          re-measuring mid-scroll. */}
      <div className="ws-list" onScroll={rowActions.hideNow}>
        <SelectionFrame selectionKey={activeId} />
        {repoOrder.length === 0 &&
          archived.length === 0 &&
          scratchTrees.length === 0 &&
          orchestratorTrees.length === 0 && (
          <div style={{ padding: '20px', color: 'var(--text-dim)', fontSize: 12 }}>
            No agents running. Click <strong>+ New</strong> above to start a workspace, a scratch session, or an orchestrator.
          </div>
        )}
        {orchestratorTrees.length > 0 && (
          <div className="repo-section orchestrator-section">
            <div className="repo-header">
              <div className="repo-collapse" style={{ cursor: 'default' }}>
                <span className="scratch-glyph" aria-hidden="true"><OrchestratorIcon /></span>
                <span className="repo-name">Orchestrators</span>
              </div>
              <span className="repo-header-actions">
                <span className="repo-count">{orchestratorTrees.length}</span>
                <button
                  className="repo-add"
                  title="New orchestrator"
                  aria-label="New orchestrator"
                  onClick={(e) => {
                    e.stopPropagation();
                    onNewOrchestrator();
                  }}
                >
                  +
                </button>
              </span>
            </div>
            {renderSpawnTreeRows(orchestratorTrees, 'orchestrator')}{/* run-position: non-run — section variant */}
          </div>
        )}
        {/* Asks — fleet decision gates addressed to the HUMAN (#161, surface B),
            aggregated across every workspace. Above Tickets: an agent is BLOCKED
            waiting on the human's ruling, which outranks not-yet-started work. A
            row deep-links to the asking workspace, where surface A's inline row
            answers it. Section vanishes when empty. */}
        <AsksSection gates={humanGates} onOpen={(wsId) => wsId && setActive(wsId)} />
        {/* Tickets — Linear issues pinned into the sidebar, i.e. work that has
            NOT started yet, sitting above the running sections as a queue. A
            ticket that has a workspace has "graduated": it drops out of here
            and its workspace row's branch-derived badge takes over, so a ticket
            is never shown twice. Section vanishes entirely when empty. */}
        {queuedTickets.length > 0 && (
          <div className="repo-section tickets-section">
            <div className="repo-header">
              <div className="repo-collapse" style={{ cursor: 'default' }}>
                <span className="scratch-glyph" aria-hidden="true"><LinearIcon /></span>
                <span className="repo-name">Tickets</span>
              </div>
              <span className="repo-header-actions">
                <span className="repo-count">{queuedTickets.length}</span>
              </span>
            </div>
            {queuedTickets.map((t) => (
              <TicketRow
                key={t.identifier}
                ticket={t}
                repos={repos}
                onOpen={() => window.orchestra.openExternal(t.url)}
                onSpawn={onSpawnFromTicket}
                onRemove={removeTicket}
              />
            ))}
          </div>
        )}
        {scratchTrees.length > 0 && (
          <div className="repo-section scratch-section">
            <div className="repo-header">
              <div className="repo-collapse" style={{ cursor: 'default' }}>
                <span className="scratch-glyph" aria-hidden="true"><ZapIcon /></span>
                <span className="repo-name">Scratch</span>
              </div>
              <span className="repo-header-actions">
                <span className="repo-count">{scratchTrees.length}</span>
                <button
                  className="repo-add"
                  title="New scratch session"
                  aria-label="New scratch session"
                  onClick={(e) => {
                    e.stopPropagation();
                    onNewScratch();
                  }}
                >
                  +
                </button>
              </span>
            </div>
            {renderSpawnTreeRows(scratchTrees, 'scratch')}
          </div>
        )}
        {shownRepos.map((repoPath) => {
          const items = activeGroups.get(repoPath) ?? [];
          // Only registered repos can be reordered — orphan repoPaths (entry
          // removed but workspaces remain) always trail and aren't draggable.
          const isRegisteredRepo = repos.some((r) => r.path === repoPath);
          const collapsed = collapsedRepos.has(repoPath);
          // `dropTargetClass` rather than an inline ternary: the shorthand
          // `dropRepo?.path === repoPath` is NOT null-safe (it yields
          // `undefined`, which matches an `undefined` repoPath and then
          // dereferences null — the #38 crash). The rule lives in
          // `shared/dnd-drop-target.ts` so all four DnD sites share one
          // implementation that a `.ts` unit test can actually bind to.
          const repoDnd =
            dragRepo === repoPath ? ' repo-dragging' : dropTargetClass(dropRepo, repoPath, 'repo-drop');
          return (
          <div
            key={repoPath}
            className={`repo-section${repoDnd}`}
            style={{ '--repo-color': repoColor(repoPath, repoPaths) } as React.CSSProperties}
            onDragOver={(e) => {
              if (!dragRepo || dragRepo === repoPath || !isRegisteredRepo) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              const pos = dropPosFromEvent(e);
              // Same class of bug as the render site: `prev?.path === repoPath`
              // short-circuits TRUE on `prev === null` + `repoPath === undefined`
              // and then throws on `prev.pos`. `nextDropTarget` keeps the
              // identity optimisation (avoid re-rendering on every dragover)
              // without the null hazard.
              setDropRepo((prev) => nextDropTarget(prev, repoPath, pos));
            }}
            onDrop={(e) => {
              if (!dragRepo) return;
              e.preventDefault();
              commitRepoDrop();
            }}
          >
            <div
              className={`repo-header${detachOver === repoPath ? ' detach-target' : ''}`}
              title={repoPath}
              draggable={isRegisteredRepo}
              onDragStart={(e) => {
                if ((e.target as HTMLElement).closest('button')) {
                  e.preventDefault();
                  return;
                }
                setDragWs(null);
                setDragRepo(repoPath);
                e.dataTransfer.effectAllowed = 'move';
                try {
                  e.dataTransfer.setData('text/plain', repoPath);
                } catch {
                  /* some platforms reject setData — drag still works */
                }
              }}
              onDragEnd={clearDnd}
              onDragOver={(e) => {
                // Dropping a NESTED row on a repo header detaches it back out
                // to a root of that repo. Roots have no parent to shed, so they
                // are ignored here and keep their repo-reorder behaviour.
                if (!dragWs?.parentId) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                setAttachTo(null);
                setDetachOver((prev) => (prev === repoPath ? prev : repoPath));
              }}
              onDrop={(e) => {
                if (!dragWs?.parentId) return;
                e.preventDefault();
                e.stopPropagation();
                commitReparent(null);
              }}
            >
              <button
                className="repo-collapse"
                aria-expanded={!collapsed}
                aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${repoLabel(repoPath)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleRepoCollapsed(repoPath);
                }}
              >
                <span className={`caret ${collapsed ? '' : 'open'}`}>▸</span>
                <span className="repo-name">{repoLabel(repoPath)}</span>
                <span className="ws-context-sep" aria-hidden="true">
                  ·
                </span>
                <RepoAccountBadge repoPath={repoPath} />
              </button>
              <span className="repo-header-actions">
                {/* Hover-only tools ride in an absolutely-positioned pill so
                    they cost the header row no resting layout width — at rest
                    the repo name gets the space instead of an invisible gap. */}
                <span className="repo-header-tools">
                  {repoRemoteUrl(repoPath) && (
                    <button
                      className="repo-scripts-btn"
                      title={`Open ${repoLabel(repoPath)} on GitHub`}
                      aria-label={`Open ${repoLabel(repoPath)} on GitHub`}
                      onClick={(e) => {
                        e.stopPropagation();
                        const url = repoRemoteUrl(repoPath);
                        if (url) window.orchestra.openExternal(url);
                      }}
                    >
                      <GitHubIcon />
                    </button>
                  )}
                  {/* Suppressed for the repo-less bucket (`repoPath === ''`,
                      see groupRootsByRepo — #38): the scripts modal is gated on
                      `{scriptsRepoPath && …}` and `Boolean('') === false`, so
                      this button set state and opened NOTHING, with no feedback
                      — a dead control. `store.setRepoScripts('')` would throw
                      `repo not found:` anyway. There is no repo to configure. */}
                  {repoPath && (
                    <button
                      className="repo-scripts-btn"
                      title={`Configure setup / run / archive scripts for ${repoLabel(repoPath)}`}
                      aria-label={`Configure scripts for ${repoLabel(repoPath)}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setScriptsRepoPath(repoPath);
                      }}
                    >
                      <GearIcon />
                    </button>
                  )}
                </span>
                <span className="repo-count">{items.length}</span>
                {/* Suppressed for the repo-less bucket (#38). This is a SAFETY
                    gate, not cosmetics: with `repoPath === ''` the click ran
                    `onAddToRepo` → `createWorkspace({repoPath: ''})` →
                    `createWorktree('')` → `simpleGit('')`, and simple-git does
                    NOT reject an empty baseDir — it falls back to
                    `process.cwd()` (measured: inside a git repo it resolved to
                    a real worktree toplevel). So this button could create a
                    branch and worktree in whatever repo the app was launched
                    from. `createWorkspace` now rejects a falsy repoPath as the
                    durable guard; hiding the control keeps the UI honest, since
                    there is no repo to add to. */}
                {repoPath && (
                  <button
                    className="repo-add"
                    title={`New workspace in ${repoLabel(repoPath)} — right-click to pick the base branch`}
                    aria-label={`New workspace in ${repoLabel(repoPath)}`}
                    onClick={(e) => onAddToRepo(e, repoPath)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setBasePicker({ repoPath, x: e.clientX, y: e.clientY });
                    }}
                  >
                    +
                  </button>
                )}
              </span>
            </div>
            {!collapsed && (() => {
              const sync = repoSync[repoPath];
              if (!sync) return null;
              return (
                <div
                  className={`repo-sync ${sync.syncing ? 'syncing' : ''} ${sync.error ? 'error' : ''}`}
                  title={
                    sync.error
                      ? `Last fetch failed: ${sync.error}`
                      : sync.syncedAt
                        ? `Last synced ${new Date(sync.syncedAt).toLocaleTimeString()}`
                        : 'Not yet synced'
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!sync.syncing) window.orchestra.syncRepoBase(repoPath);
                  }}
                >
                  <span className="repo-sync-base">{sync.baseBranch}</span>
                  {!sync.hasUpstream ? (
                    <span className="repo-sync-status muted">no upstream</span>
                  ) : sync.behind === 0 && sync.ahead === 0 ? (
                    <span className="repo-sync-status muted">
                      up to date
                    </span>
                  ) : (
                    <span className="repo-sync-status">
                      {sync.behind > 0 && <span className="behind">↓{sync.behind}</span>}
                      {sync.ahead > 0 && <span className="ahead">↑{sync.ahead}</span>}
                    </span>
                  )}
                  {sync.syncing && <span className="repo-sync-spinner" />}
                </div>
              );
            })()}
            {!collapsed &&
              (() => {
                // Render one workspace row. Used flat (all-local repo, today's
                // layout, unchanged) or under a per-node header when the repo
                // also has sandbox-hosted workspaces. Carries the orchestrator
                // tree depth so nested children keep their indentation in either
                // layout.
                const renderWs = ({ ws: w, depth }: TreeRow) => {
              const s = stats[w.id];
              const hasChanges = !!s && (s.additions > 0 || s.deletions > 0);
              const kids = forest.childrenOf.get(w.id) ?? [];
              const collapsible = kids.length > 0;
              const isCollapsed = collapsible && isFolded(w.id);
              // Every agent under this row, however deep — counted only when
              // collapsed, as the hidden-agents pill (same as the pinned tree).
              const hiddenKids = isCollapsed ? collectDescendants(w.id, forest.childrenOf) : [];
              // Coordinator rollup (see the pinned-tree path).
              const rolled = collapsible
                ? rollupStatus({ status: w.status, autoUnread: depth === 0 && w.autoUnread }, collectDescendants(w.id, forest.childrenOf))
                : null;
              // Shares `dropTargetClass` with the repo section above, so the two
              // cannot drift apart — the previous version asserted that in a
              // comment while leaving the two `setState` updaters unguarded.
              const wsDnd =
                dragWs?.id === w.id
                  ? ' dragging'
                  : attachTo === w.id
                    ? ' attach-target'
                    : dropTargetClass(dropWs, w.id, 'drop');
              // Spawned children are positioned by the orchestrator tree, not by
              // manual order, so they are not drag-reorderable (only depth-0
              // roots are). Indent each level; a child in a different repo than
              // its orchestrator gets a small repo tag so the nesting reads.
              const isChild = depth > 0;
              const crossRepoChild = isChild && w.repoPath !== repoPath;
              return (
                <Fragment key={w.id}>
                {ticketHeader(w, depth)}
                <div
                  inert={foldedRows.has(w.id)}
                  className={`ws-item ${activeId === w.id ? 'active' : ''}${rowTreeClass(w.id)} ${w.mergedAt && !w.divergedFromBase ? 'merged' : ''}${isChild ? ' ws-child' : ''}${w.markedUnread ? ' unread' : ''}${pauseDimClass(pauseOverview, w.id)}${vagueDimClass(vagueMarks, w.id)}${wsDnd}`}
                  style={isChild ? ({ '--ws-depth': depth } as React.CSSProperties) : undefined}
                  onClick={() => setActive(w.id)}
                  // Actions float outside the sidebar, anchored to this row.
                  onMouseEnter={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    rowActions.show({
                      key: w.id,
                      rect: { top: r.top, bottom: r.bottom, right: r.right },
                      content: (
                        <>
                          <UnreadToggle w={w} onToggle={onToggleUnread} />
                          <NoAgentRestart w={w} onDone={rowActions.hideNow} />
                    <PauseRowActions wsId={w.id} rect={{ top: r.top, bottom: r.bottom, right: r.right }} />
                          {!w.host ? (
                            <button
                              className="ws-icon-btn"
                              title="Import to sandbox — move this workspace into an always-on sandbox container"
                              aria-label={`Import workspace ${w.name} to sandbox`}
                              onClick={(e2) => { rowActions.hideNow(); onImportToSandbox(e2, w.id, w.name); }}
                            >
                              <SandboxUploadIcon />
                            </button>
                          ) : (
                            <button
                              className="ws-icon-btn"
                              title="Return to this machine — restore the workspace from its sandbox to a local worktree"
                              aria-label={`Return workspace ${w.name} from sandbox`}
                              onClick={(e2) => { rowActions.hideNow(); onEjectFromSandbox(e2, w.id, w.name); }}
                            >
                              <SandboxDownloadIcon />
                            </button>
                          )}
                          <button
                            className="ws-icon-btn"
                            title="Archive workspace"
                            aria-label={`Archive workspace ${w.name}`}
                            onClick={(e2) => { rowActions.hideNow(); onArchive(e2, w.id); }}
                          >
                            <ArchiveIcon />
                          </button>
                        </>
                      ),
                    });
                  }}
                  onMouseLeave={rowActions.scheduleHide}
                  // Nested rows are now draggable too — not to reorder them
                  // (the spawn tree owns their position), but so they can be
                  // dragged OUT to detach or onto another orchestrator.
                  draggable={renamingId !== w.id}
                  onDragStart={(e) => {
                    if ((e.target as HTMLElement).closest('button, input')) {
                      e.preventDefault();
                      return;
                    }
                    e.stopPropagation();
                    setDragRepo(null);
                    setDragWs({
                      id: w.id,
                      repoPath: w.repoPath,
                      parentId: w.parentId,
                      nested: isChild,
                    });
                    e.dataTransfer.effectAllowed = 'move';
                    try {
                      e.dataTransfer.setData('text/plain', w.id);
                    } catch {
                      /* some platforms reject setData — drag still works */
                    }
                  }}
                  onDragOver={(e) => {
                    if (!dragWs) return;
                    // #439: ANY row is an attach target; where a row can ALSO be reordered onto, the middle of the row
                    // attaches and its top / bottom quarter reorders (`dropIntent`). A row that cannot be reordered onto
                    // attaches over its whole height.
                    const intent = dropIntent({ canAttach: canAttachTo(w), canReorder: canReorderOnto(w, isChild), yFraction: yFractionOf(e) });
                    if (intent === null) return;
                    e.preventDefault();
                    if (intent === 'attach') {
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = 'move';
                      setDropWs(null);
                      setAttachTo((prev) => (prev === w.id ? prev : w.id));
                      return;
                    }
                    // Same-repo reordering only — cross-repo drops are a no-op, and tree-nested rows are not reorder
                    // targets (neither as the dragged row nor as the target).
                    e.dataTransfer.dropEffect = 'move';
                    setAttachTo(null);
                    setDropWs((prev) => nextDropTarget(prev, w.id, intent));
                  }}
                  onDrop={(e) => {
                    if (!dragWs) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (attachTo === w.id) commitReparent(w.id);
                    else commitWsDrop();
                  }}
                  onDragEnd={clearDnd}
                >
                  {/* Same treatment as the pinned spawn-tree rows: no left
                      caret, no `╰─`. The chevron moves to the row's right edge
                      (below). An OPS worktree renders through THIS path,
                      never the pinned one, so both paths must change together
                      or the two kinds of orchestrator drift apart visually. */}
                  <PauseAwareGlyph wsId={w.id}>
                  <WorkspaceStatusGlyph
                    status={(rolled?.status ?? w.status) as WorkspaceStatus}
                    hibernated={!rolled && w.hibernatedAt !== undefined}
                    unread={!!w.markedUnread}
                    autoUnread={!isChild && !!w.autoUnread}
                    looping={!!w.loopingSince}
                    stopReason={!rolled && isActionableStopReason(w.lastStopReason) ? w.lastStopReason : undefined}
                    title={rolled ? rollupTitle(statusGlyphTitle(w, tools[w.id]), rolled) : statusGlyphTitle(w, tools[w.id])}
                    size={isChild ? 'sm' : undefined}
                    neverRan={isChild && !w.lastTurnStartAt}
                  />
                  </PauseAwareGlyph>
                  <div className="ws-body">
                    <div className="ws-name-row">
                      {renamingId === w.id ? (
                        <input
                          className="ws-name-input"
                          autoFocus
                          value={renameDraft}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => commitRename(w)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitRename(w);
                            else if (e.key === 'Escape') setRenamingId(null);
                          }}
                        />
                      ) : (
                        <div
                          className="ws-name"
                          title={withStatusNote(
                            withExLabel(
                              w.branchManuallySet
                                ? `${nameTip(w)} (locked)`
                                : `${nameTip(w)} — double-click to rename`,
                              w.formerBranch,
                            ),
                            w,
                          )}
                          onDoubleClick={(e) => startRename(e, w)}
                        >
                          <SpaceName w={w} group={ticketOf.get(w.id)?.headed ? ticketOf.get(w.id)!.group : undefined} />
                        </div>
                      )}
                      <PauseRowBadge wsId={w.id} />
                <VagueRowBadge wsId={w.id} />
                      {isCollapsed && <VagueFoldHint hidden={hiddenKids} />}
                      {/* #88 — same badge on the repo-section render path.
                          Both paths render the same component so the two can
                          never drift apart. */}
                      <QueueStallBadge w={w} />
                      <BootStallBadge workspaceId={w.id} />
                      <BackgroundScriptsCount wsId={w.id} />
                      <WorkspaceContextBadge workspaceId={w.id} />
                      <WorkspaceRowAccountBadge workspaceId={w.id} parentId={w.parentId} />
                      <span className="ws-pills">
                      {isCollapsed && hiddenKids.length > 0 && (
                        <span
                          className="ws-hidden-count"
                          title={`${hiddenKids.length} hidden agent${hiddenKids.length === 1 ? '' : 's'}: ${hiddenKids
                            .map((h) => (h.markedUnread ? `${spaceLabel(h)} (unread)` : spaceLabel(h)))
                            .join(', ')}`}
                        >
                          <HiddenAgentsDots hidden={hiddenKids} />
                        </span>
                      )}
                      {crossRepoChild && (
                        <RepoChip
                          label={repoLabel(w.repoPath)}
                          color={repoColor(w.repoPath, repoPaths)}
                          title={`Spawned into ${repoLabel(w.repoPath)} (different repo than its orchestrator)`}
                        />
                      )}
                      {!!w.unpushedAhead && w.unpushedAhead > 0 && (
                        <span
                          className="unpushed-pill"
                          title={`${w.unpushedAhead} commit${w.unpushedAhead === 1 ? '' : 's'} not yet on origin — ready to push`}
                        >
                          <UnpushedIcon />
                          <span className="unpushed-n">{w.unpushedAhead}</span>
                        </span>
                      )}
                      {hasChanges && (
                        <span className="diff-indicator compact" title={`${s.files} file${s.files === 1 ? '' : 's'} changed`}>
                          {s.additions > 0 && <span className="add">+{s.additions}</span>}
                          {s.deletions > 0 && <span className="del">−{s.deletions}</span>}
                        </span>
                      )}
                      {w.setupStatus === 'failed' && (
                        <span
                          className="setup-pill failed"
                          title={`Setup script failed: ${w.setupError ?? 'see log'}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setActive(w.id);
                          }}
                        >
                          setup
                        </span>
                      )}
                      {w.setupStatus === 'running' && (
                        <span className="setup-pill running" title="Setup script running">
                          setup…
                        </span>
                      )}
                      <CiBadge checks={checks[w.id]} onFix={() => onFixChecks(w)} />
                      <ProtoRowRight w={w} slot="end" headed={ticketOf.get(w.id)?.headed} />
                      </span>
                    </div>
                    <ProtoRowRight w={w} slot="below" headed={ticketOf.get(w.id)?.headed} />
                    <PauseRowNote wsId={w.id}>{null}</PauseRowNote>
              <VagueRowNote wsId={w.id} />
              <BouclePhaseNote w={w} onMerged={onMergedTickets} />
                  </div>
                  {/* Right-edge collapse control — mirrors the pinned-tree
                      rows. An OPS worktree gets its chevron here. */}
                  {collapsible && (
                    <button
                      className="ws-chevron"
                      aria-expanded={!isCollapsed}
                      aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} agents nested under ${spaceLabel(w)}`}
                      title={
                        isCollapsed
                          ? `Show ${hiddenKids.length} nested agent${hiddenKids.length === 1 ? '' : 's'}`
                          : 'Hide nested agents'
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleOrchCollapsed(w.id);
                      }}
                    >
                      <ChevronIcon open={!isCollapsed} />
                    </button>
                  )}
                  <PauseRowBar wsId={w.id} />
                </div>
                </Fragment>
              );
                }; // end renderWs

                // Apply the same depth-first collapse fold the pinned spawn-tree
                // sections use, so folding an OPS worktree hides its
                // subtree here too. Rows are depth-first, so a collapsed node
                // hides every deeper row that follows it until the walk climbs
                // back to its depth.
                const visibleItems: TreeRow[] = [];
                let skipBelow: number | null = null;
                for (const row of items) {
                  if (skipBelow !== null && row.depth > skipBelow) {
                    foldedRows.add(row.ws.id);
                    foldedByTree.add(row.ws.id);
                    visibleItems.push(row);
                    continue;
                  }
                  skipBelow = null;
                  visibleItems.push(row);
                  if (isFolded(row.ws.id)) skipBelow = row.depth;
                }
                // `items` are orchestrator-tree rows ({ ws, depth }); surface
                // each row's host so groupByHost (which keys off `host`) can
                // bucket the rows while renderWs still gets its depth.
                const nodeGroups = groupByHost(
                  visibleItems.map((r) => ({ ...r, host: r.ws.host })),
                );
                // All-local repo: flat list, byte-for-byte the previous layout.
                if (!nodeGroups) return visibleItems.map(renderWs);
                // Mixed repo: a collapsible header per node, rows beneath.
                return nodeGroups.map(({ key, items: nodeItems }) => {
                  const hostId = `${repoPath}::${key}`;
                  const hostCollapsed = collapsedHosts.has(hostId);
                  const remote = key !== 'local';
                  return (
                    <div key={hostId} className="host-group">
                      <div className="host-group-header">
                        <button
                          className="host-collapse"
                          aria-expanded={!hostCollapsed}
                          aria-label={`${hostCollapsed ? 'Expand' : 'Collapse'} ${hostLabel(key)}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleHostCollapsed(hostId);
                          }}
                        >
                          <span className={`caret ${hostCollapsed ? '' : 'open'}`}>▸</span>
                          <span className={`host-dot ${remote ? 'remote' : 'local'}`} aria-hidden="true" />
                          <span className="host-name" title={remote ? hostLabel(key) : 'Runs on this computer'}>
                            {hostLabel(key)}
                          </span>
                        </button>
                        <span className="host-count">{nodeItems.length}</span>
                      </div>
                      {!hostCollapsed && nodeItems.map(renderWs)}
                    </div>
                  );
                });
              })()}
          </div>
          );
        })}

        {soundSettingsOpen && <SoundSettings onClose={() => setSoundSettingsOpen(false)} />}
        {appearanceOpen && <SidebarAppearanceSettings onClose={() => setAppearanceOpen(false)} />}
        {busSwitchSettingsOpen && (
          <BusSwitchSettings onClose={() => setBusSwitchSettingsOpen(false)} />
        )}
        {modelDefaultsOpen && (
          <ModelDefaultsSettings
            workspaceId={activeId ?? undefined}
            onClose={() => setModelDefaultsOpen(false)}
          />
        )}
        {memoryGuardOpen && <MemoryGuardSettings onClose={() => setMemoryGuardOpen(false)} />}
        {blocHtmlOpen && <BlocHtmlSettings onClose={() => setBlocHtmlOpen(false)} />}
        {vagueSettingsOpen && <VagueEndormieSettings onClose={() => setVagueSettingsOpen(false)} />}
        {browserSettingsOpen && <BrowserSettings onClose={() => setBrowserSettingsOpen(false)} />}
        {accesMobileOpen && <AccesMobileSettings onClose={() => setAccesMobileOpen(false)} />}
        {slackBotOpen && <SlackBotSettings onClose={() => setSlackBotOpen(false)} />}
        {voiceDictOpen && <VoiceDictionarySettings onClose={() => setVoiceDictOpen(false)} />}
        {accountsSettingsOpen && (
          <AccountsSettings
            autoLoginId={accountLoginRequest}
            onClose={() => {
              setAccountsSettingsOpen(false);
              setAccountLoginRequest(null);
            }}
          />
        )}
        {linearSettingsOpen && (
          <LinearSettings
            onClose={() => setLinearSettingsOpen(false)}
            onChanged={refreshEnvStatus}
          />
        )}
        {scriptsRepoPath && (
          <RepoScriptsModal
            repoPath={scriptsRepoPath}
            repoName={repoLabel(scriptsRepoPath)}
            // A repo can only be removed once it holds no workspaces at all
            // (active, archived, or scratch) — otherwise main rejects the call
            // to avoid orphaning worktrees. Gate the modal's danger zone on the
            // same rule so we never offer an action that's bound to fail.
            canRemove={
              repos.some((r) => r.path === scriptsRepoPath) &&
              !workspaces.some((w) => w.repoPath === scriptsRepoPath)
            }
            onRemove={async () => {
              const removed = await onRemoveRepo(scriptsRepoPath);
              if (removed) setScriptsRepoPath(null);
            }}
            onClose={() => setScriptsRepoPath(null)}
          />
        )}
        {basePicker && (
          <NewWorkspaceBranchPopover
            repoPath={basePicker.repoPath}
            repoName={repoLabel(basePicker.repoPath)}
            defaultBranch={repos.find((r) => r.path === basePicker.repoPath)?.defaultBranch}
            anchor={{ x: basePicker.x, y: basePicker.y }}
            onClose={() => setBasePicker(null)}
            onPick={(branch) => {
              const repoPath = basePicker.repoPath;
              setBasePicker(null);
              createWorkspace({ repoPath, baseBranch: branch }).catch((err) =>
                dialog.error('Could not create workspace', (err as Error).message),
              );
            }}
          />
        )}

        <EmptyReposFold
          repos={emptyRepoPaths.map((path) => ({
            path,
            name: repoLabel(path),
            color: repoColor(path, repoPaths),
            remoteUrl: repoRemoteUrl(path),
            nested: workspaces.filter((w) => !w.archived && w.repoPath === path).length,
          }))}
          open={emptyReposOpen}
          onToggle={() => setEmptyReposOpen(!emptyReposOpen)}
          onAdd={onAddToRepo}
          onPickBase={(repoPath, x, y) => setBasePicker({ repoPath, x, y })}
          onConfigure={setScriptsRepoPath}
        />
        {archived.length > 0 && (
          <div className="archived-section">
            <button
              className="archived-toggle"
              onClick={() => setArchivedOpen((v) => !v)}
              aria-expanded={archivedOpen}
            >
              <span className={`caret ${archivedOpen ? 'open' : ''}`}>▸</span>
              <span>Archived</span>
              <span className="repo-count">{archived.length}</span>
            </button>
            {archivedOpen && (
              <div className="archived-list">
                {bulkDelete ? (
                  <div className="archived-bar archived-bar-progress">
                    <div className="archived-progress-label">
                      Deleting {bulkDelete.done} of {bulkDelete.total}…
                    </div>
                    <div className="archived-progress-track">
                      <div
                        className="archived-progress-fill"
                        style={{ width: `${(bulkDelete.done / bulkDelete.total) * 100}%` }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="archived-bar">
                    <label className="archived-check" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={allArchivedSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = someArchivedSelected;
                        }}
                        onChange={toggleSelectAllArchived}
                        aria-label={allArchivedSelected ? 'Deselect all' : 'Select all archived'}
                      />
                    </label>
                    <span className="archived-bar-count">
                      {selectedArchived.size > 0 ? `${selectedArchived.size} selected` : 'Select all'}
                    </span>
                    {selectedArchived.size > 0 && (
                      <button
                        className="archived-bar-delete"
                        onClick={onDeleteSelectedArchived}
                      >
                        Delete {selectedArchived.size}
                      </button>
                    )}
                  </div>
                )}
                {archived.map((w) => {
                  const isSelected = selectedArchived.has(w.id);
                  const isDeleting = deletingIds.has(w.id);
                  return (
                    <div
                      key={w.id}
                      className={`ws-item archived${isSelected ? ' selected' : ''}${isDeleting ? ' deleting' : ''}`}
                      title={w.name}
                    >
                      <label
                        className="archived-check"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          disabled={isDeleting}
                          onChange={() => toggleArchivedSelection(w.id)}
                          aria-label={`Select workspace ${w.name}`}
                        />
                      </label>
                      <div className={`ws-dot ${w.status as WorkspaceStatus}`} />
                      <div className="ws-meta">
                        <div className="ws-name" title={w.formerBranch || w.spaceName ? withExLabel(nameTip(w), w.formerBranch) : undefined}>{spaceLabel(w)}</div>
                        <div className="ws-sub">
                          {repoLabel(w.repoPath)} · {w.agent}
                        </div>
                      </div>
                      {isDeleting ? (
                        <span
                          className="ws-spinner"
                          title="Deleting worktree from disk…"
                          aria-label="Deleting"
                          role="status"
                        />
                      ) : (
                        <>
                          <button
                            className="ws-icon-btn"
                            title="Restore workspace"
                            aria-label={`Restore workspace ${w.name}`}
                            onClick={(e) => onUnarchive(e, w.id)}
                          >
                            <RestoreIcon />
                          </button>
                          <button
                            className="ws-icon-btn danger"
                            title="Delete workspace permanently"
                            aria-label={`Delete workspace ${w.name}`}
                            onClick={(e) => onDelete(e, w.id, w.name)}
                          >
                            <TrashIcon />
                          </button>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
      {envNotices.length > 0 && (
        <div className="env-notices">
          {envNotices.map((it) => (
            <div key={it.id} className="env-notice" role="status">
              <span className="env-notice-icon" aria-hidden="true">
                <SetupIcon />
              </span>
              <div className="env-notice-body">
                <div className="env-notice-title">{it.label} not configured</div>
                <div className="env-notice-detail">
                  {it.detail}
                  {it.id === 'linear' ? (
                    <>
                      {' '}
                      <button
                        className="env-notice-link"
                        onClick={() => setLinearSettingsOpen(true)}
                      >
                        Set API key…
                      </button>
                    </>
                  ) : (
                    it.docsUrl && (
                      <>
                        {' '}
                        <button
                          className="env-notice-link"
                          onClick={() => it.docsUrl && window.orchestra.openExternal(it.docsUrl)}
                        >
                          Get a key
                        </button>
                      </>
                    )
                  )}
                </div>
              </div>
              <button
                className="env-notice-dismiss"
                title="Dismiss"
                aria-label={`Dismiss ${it.label} setup notice`}
                onClick={() => dismissEnvNotice(it.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <InsightsSection />
      <UsageBars />
      {/* « Mise à jour disponible »: a newer Claude Code is published than the one installed; the button lives in its popover. */}
      <ClaudeCodeUpdateStrip />
      {/* Bot slack status (prototype verdict B, 2026-12-18): shown only while the feature is on; a click opens its Settings. */}
      <SlackBotStrip onOpen={() => setSlackBotOpen(true)} />
      {/* Icon-only footer: four tertiary destinations behind tooltips + the
          version. Labels moved to title/aria-label so the row costs one slim
          line regardless of sidebar width. */}
      <PauseUnreadableStrip />
      {/* #330 (D-Q8 A): directory watchers degraded — updates may lag; same slot and style as the Pause strip above, gone by itself when they are back. */}
      <WatchersStrip />
      <div className="sidebar-footer">
        <button
          className={`sidebar-footer-link${page === 'resources' ? ' active' : ''}`}
          onClick={() => setPage(page === 'resources' ? 'workspaces' : 'resources')}
          title="Resources — live CPU, memory, disk and token usage of every agent"
          aria-label="Open the Resources page"
          aria-pressed={page === 'resources'}
        >
          <ResourcesIcon />
        </button>
        {/* Read-only fleet-bus projection (#118). Same toggle contract as
            Resources: clicking the active entry returns to the workspaces. */}
        <button
          className={`sidebar-footer-link${page === 'bus' ? ' active' : ''}`}
          onClick={() => setPage(page === 'bus' ? 'workspaces' : 'bus')}
          title="Fleet bus — runs, messages, lots, gates and shadow divergence (read-only)"
          aria-label="Open the fleet bus page"
          aria-pressed={page === 'bus'}
        >
          <BusIcon />
        </button>
        <button
          className="sidebar-footer-link"
          onClick={() => window.orchestra.openExternal('https://github.com/lcsmas/orchestra')}
          title="Open Orchestra on GitHub (lcsmas/orchestra)"
          aria-label="Open Orchestra on GitHub"
        >
          <GitHubIcon />
        </button>
        <button
          className="sidebar-footer-link"
          onClick={() => void window.orchestra.revealLogs()}
          title="Reveal Orchestra's diagnostic log file (for bug reports)"
          aria-label="Open diagnostic logs"
        >
          <LogsIcon />
        </button>
        <button
          className="sidebar-footer-link"
          onClick={() => setLinearSettingsOpen(true)}
          title="Linear API key — used by pinned tickets"
          aria-label="Linear settings"
        >
          <LinearIcon />
        </button>
        {version && (
          <span className="sidebar-footer-version" title="Orchestra version">
            v{version}
          </span>
        )}
      </div>
      {/* Portalled to <body>, so it can paint past the sidebar's right edge
          (the list clips and `.app` is a grid). */}
      <RowActionsPopover
        target={rowActions.target}
        onEnter={rowActions.cancelClose}
        onLeave={rowActions.scheduleHide}
      />
      {/* #257 — the Pause douce / dure choice, or a refusal explained; portalled like the pill above. */}
      <PauseMenuHost />
    </aside>
  );
}
