import { spaceLabel } from '../../shared/space-name';
import { gatewayText } from '../../shared/usage-gateway';
import { useEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import { loginColor } from './AccountBadge';
import { formatResetsIn, formatUpdatedAgo } from './UsageBars';
import { WorkspaceStatusGlyph, statusGlyphTitle } from './WorkspaceStatusGlyph';
import { isActionableStopReason } from '../../shared/usage-resume';
import { groupSnapshot, type ResourceSnapshot, type SessionGroup, type SessionResourceStat } from '../../shared/resources';
import { containersChipTitle, unattributedWarning } from '../../shared/container-accounting';
import { leftoverChipTitle, leftoverWord, leftoversNote } from '../../shared/member-memory';
import { browserChipOf, type BrowserChip, type BrowserLeftoverView } from '../../shared/browser-chip';
import { CAP_NOT_APPLIED_TIP, CAP_UNPROTECTED_TIP, capSummaryLine } from '../../shared/memory-cap-view';
import { roomChipOf } from '../../shared/keeper-room';
import { appMemoryExcludingTabs, browserChipText, browserChipTitle } from '../../shared/browser-tab-memory';
import { CapBar } from './CapBar';
import type { UsageErrorKind, UsageWindow, Workspace } from '../../shared/types';
import { classifyVolume, worstLevel, type DiskLevel, type VolumeStat } from '../../shared/disk-space';

// The Resources page: a live monitor of everything Orchestra is consuming.
// System side (CPU / memory / processes / disk) comes from `resources:sample`,
// polled every SAMPLE_MS while the page is open and the document visible —
// there is no push channel and no background cost when closed. Token usage
// reuses the store slices the existing account pollers already keep fresh
// (accountUsage / globalUsage / workspaceAccounts), so that half adds no IPC.

const SAMPLE_MS = 2000;
// ~3 minutes of trace at the 2s cadence. Enough to see a spike's shape without
// the sparkline compressing into noise.
const HISTORY_LEN = 90;

function formatBytes(n: number | null | undefined): string {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return mb < 10 ? `${mb.toFixed(1)} MB` : `${Math.round(mb)} MB`;
  const gb = mb / 1024;
  return gb < 10 ? `${gb.toFixed(2)} GB` : `${gb.toFixed(1)} GB`;
}

function formatCpu(pct: number): string {
  return `${Math.round(pct)}%`;
}

function formatTokens(n: number | undefined): string {
  if (n == null) return '—';
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

// Same thresholds as the sidebar UsageBars — limits are genuine status, so
// they get the status colors. CPU/memory meters deliberately do NOT use these
// (high CPU isn't a problem state); they stay on the accent hue.
function severityVar(pct: number): string {
  if (pct >= 90) return 'var(--red)';
  if (pct >= 75) return 'var(--yellow)';
  return 'var(--accent)';
}

function usageErrorText(kind: UsageErrorKind | null): string {
  switch (kind) {
    case 'no-scope':
      return 'no usage scope';
    case 'rate-limited':
      return 'rate limited';
    case 'not-logged-in':
      return 'not logged in';
    case 'no-dir':
      return 'no config dir';
    default:
      return 'usage unavailable';
  }
}

/** The signature mark of the page: a small right-aligned CPU trace. New
 *  samples enter from the right; the area fill keeps it readable at 20px
 *  tall. Scale is max(100, peak) so a quiet agent isn't magnified into
 *  fake drama and a hot one isn't clipped. */
function Spark({ values, width = 96, height = 22 }: { values: number[]; width?: number; height?: number }) {
  const peak = values.reduce((m, v) => Math.max(m, v), 0);
  const max = Math.max(100, peak);
  if (values.length < 2) {
    return <svg className="res-spark" width={width} height={height} aria-hidden="true" />;
  }
  const step = width / (HISTORY_LEN - 1);
  const pts = values.map((v, i) => {
    const x = width - (values.length - 1 - i) * step;
    const y = height - 1.5 - (Math.min(v, max) / max) * (height - 3);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const first = pts[0].split(',')[0];
  const area = `M ${pts[0]} L ${pts.slice(1).join(' L ')} L ${width},${height} L ${first},${height} Z`;
  return (
    <svg className="res-spark" width={width} height={height} aria-hidden="true">
      <path d={area} fill="var(--accent)" opacity="0.14" stroke="none" />
      <polyline
        points={pts.join(' ')}
        fill="none"
        stroke="var(--accent)"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** One labeled meter row (account cards / disk): label, track, value, and an
 *  optional right-hand detail ("resets in 3h 12m"). `pct` drives the fill;
 *  `text` is what's printed. */
function Meter({
  label,
  pct,
  text,
  fill,
  detail,
}: {
  label: string;
  pct: number;
  text: string;
  fill: string;
  detail?: string;
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <div className="res-meter">
      <span className="res-meter-label">{label}</span>
      <div className="usage-bar-track">
        <div className="usage-bar-fill" style={{ width: `${clamped}%`, background: fill }} />
      </div>
      <span className="res-meter-value">{text}</span>
      <span className="res-meter-detail">{detail ?? ''}</span>
    </div>
  );
}

/** Compact CPU cell for table rows: a slim track + percent, no label. The
 *  fill maxes out at one full core; the printed number keeps counting past
 *  it (a multi-threaded build can legitimately read 300%). */
function CpuCell({ pct }: { pct: number }) {
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <span className="res-cpu-cell">
      <span className="usage-bar-track">
        <span
          className="usage-bar-fill"
          style={{ width: `${clamped}%`, background: 'var(--accent)', display: 'block' }}
        />
      </span>
      <span className="res-cell">{formatCpu(pct)}</span>
    </span>
  );
}

/** #331 (D-Q4 A'): the row's « 🌐 N arrêtés » chip — a remote (sandbox) row has no local browsers. Exported: the screenshot gate asks the SAME function the page does. */
export function browsersChipFor(view: BrowserLeftoverView | undefined, row: { remote: boolean; key: string }): BrowserChip | null {
  return row.remote ? null : browserChipOf(view, row.key);
}

interface AgentRow extends SessionGroup {
  ws: Workspace | null;
  /** Display name when the workspace record is unknown (stale session). */
  fallbackName: string;
}

/** Session-kind chips; a keeper-hosted structured agent (`sdk`) reads « agent » — it IS the workspace's agent, just not under a PTY — and a workspace with attributed containers gets the 🐳 chip
 *  (#293, D-pick4 A): count in the label, the measured figure in the tooltip (it is already part of the row's memory figure). */
function SessionChips({ sessions, containers, reliquats, browsers, room, browser }: { sessions: SessionResourceStat[]; containers?: SessionGroup['containers']; reliquats?: SessionGroup['reliquats']; browsers?: BrowserChip | null; room?: SessionGroup['room']; browser?: SessionGroup['browser'] }) {
  const roomChip = roomChipOf(room);
  return (
    <span className="res-chips">
      {sessions.map((s) => (
        <span key={s.ptyId} className={`res-chip ${s.kind === 'sdk' ? 'agent' : s.kind}`} title={s.kind === 'sdk' ? 'structured agent (its CLI runs in a detached keeper)' : undefined}>
          {s.kind === 'sdk' ? 'agent' : s.kind}
        </span>
      ))}
      {containers && (
        <span className="res-chip docker" data-res-containers={containers.count} title={containersChipTitle(containers)}>
          {'\u{1F433}'} {containers.count}
        </span>
      )}
      {/* #328 (D-Q3 option A): leftover processes this workspace launched that outlived its session — hidden at 0 and for a member whose scope is not tracked; yellow because it IS a problem state */}
      {reliquats && reliquats.count > 0 && (
        <span className="res-chip reliquat" data-res-leftovers={reliquats.count} title={leftoverChipTitle(reliquats)}>
          {'\u26A0'} {leftoverWord(reliquats.count)}
        </span>
      )}
      {/* #343 (D-pick B): keeper + CLI close to the room under the scope's backstop — hidden under 70 %, amber 70–99 %, red from 100 % (k alone fills the room); the same sentence is the MEM tooltip's last line */}
      {roomChip && (
        <span className={`res-chip room tone-${roomChip.tone}`} data-res-room={room?.pct} data-res-room-tone={roomChip.tone} title={roomChip.title}>
          {roomChip.text}
        </span>
      )}
      {/* #394: the workspace's open browser tabs — their renderer memory is already part of the row's figure (the chip says how much) */}
      {browser && (
        <span className="res-chip tabs" data-res-tabs={browser.tabs} data-res-tabs-bytes={browser.bytes ?? ''} title={browserChipTitle(browser)}>
          {'\u{1F5C2}'} {browserChipText(browser)}
        </span>
      )}
      {browsers && (
        <span className="res-chip browsers" data-res-browsers={browsers.count} title={browsers.title}>
          {'\u{1F310}'} {browsers.count} {browsers.count === 1 ? 'arrêté' : 'arrêtés'}
        </span>
      )}
    </span>
  );
}

function AgentRowView({
  row,
  trace,
  diskBytes,
  ctxTokens,
  accountLabel,
  browsers,
  capLevels,
}: {
  row: AgentRow;
  trace: number[];
  diskBytes: number | undefined;
  ctxTokens: number | undefined;
  accountLabel: string | null;
  browsers: BrowserChip | null;
  capLevels: { softGb: number; hardGb: number } | null;
}) {
  const [open, setOpen] = useState(false);
  const procs = row.sessions.flatMap((s) => s.processes).sort((a, b) => b.memBytes - a.memBytes);
  const reliquatProcs = row.reliquats?.procs ?? []; // #328: the member's heaviest Reliquats (outside its process tree), shown after the tree's processes
  const name = row.ws ? spaceLabel(row.ws) : row.fallbackName;
  const repo = row.ws?.repoPath ? row.ws.repoPath.split('/').pop() : row.ws ? 'scratch' : '';
  return (
    <>
      {/* div[role=button], not <button>: interactive content (chips) may nest inside,
          which is invalid inside a real <button>. */}
      <div
        className={`res-agent-row${open ? ' open' : ''}`}
        data-res-ws={row.key}
        role="button"
        tabIndex={0}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return; // let a nested control keep Enter/Space
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        aria-expanded={open}
        title={open ? 'Hide processes' : 'Show processes'}
      >
        {/* The row's grid reserves a 12px first column, which is exactly the
            glyph's width — so the ring drops in with no layout change. */}
        <WorkspaceStatusGlyph
          status={row.ws?.status ?? 'idle'}
          hibernated={row.ws?.hibernatedAt !== undefined}
          unread={!!row.ws?.markedUnread}
          autoUnread={!!row.ws?.autoUnread}
          looping={!!row.ws?.loopingSince}
          stopReason={isActionableStopReason(row.ws?.lastStopReason) ? row.ws.lastStopReason : undefined}
          title={row.ws ? statusGlyphTitle(row.ws) : 'Agent is idle'}
        />
        <span className="res-agent-name">
          <span className="res-agent-branch">{name}</span>
          <span className="res-agent-sub">
            {repo}
            {accountLabel && (
              <span className="res-agent-account" style={{ color: loginColor(accountLabel) }}>
                {accountLabel}
              </span>
            )}
          </span>
        </span>
        <SessionChips sessions={row.sessions} containers={row.containers} reliquats={row.reliquats} browsers={browsers} room={row.room} browser={row.browser} />
        {row.remote ? (
          <span className="res-remote-note">runs in sandbox — no local footprint</span>
        ) : row.containerOnly || row.scopeOnly || row.browserOnly ? (
          <>
            <span className="res-col-trace" />
            <span className="res-cell dim">—</span>
            <span className="res-cell">{formatBytes(row.browserOnly && row.browser?.bytes == null && !row.containers ? null : row.memBytes)}</span>
            <span className="res-cell dim res-col-procs">—</span>
          </>
        ) : (
          <>
            <span className="res-col-trace">
              <Spark values={trace} />
            </span>
            <CpuCell pct={row.cpuPct} />
            {row.cap ? (
              <span className="res-cell res-mem">
                {formatBytes(row.memBytes)}
                <CapBar cap={row.cap} levels={capLevels} room={row.room} />
              </span>
            ) : row.capNote === 'not-applied' ? (
              <span className="res-cell res-mem-nocap" title={CAP_NOT_APPLIED_TIP} data-res-nocap="" tabIndex={0} role="note" aria-label={`${formatBytes(row.memBytes)} — ${CAP_NOT_APPLIED_TIP}`}>
                {formatBytes(row.memBytes)}
              </span>
            ) : row.capNote === 'unprotected' ? (
              <span className="res-cell res-mem-nocap res-mem-unprotected" title={CAP_UNPROTECTED_TIP} data-res-unprotected="" tabIndex={0} role="note" aria-label={`${formatBytes(row.memBytes)} — ${CAP_UNPROTECTED_TIP}`}>
                {formatBytes(row.memBytes)}
              </span>
            ) : (
              <span className="res-cell">{formatBytes(row.memBytes)}</span>
            )}
            <span className="res-cell dim res-col-procs">{row.procCount}</span>
          </>
        )}
        <span className="res-cell dim res-col-disk">{formatBytes(diskBytes)}</span>
        <span className="res-cell dim res-col-ctx">{formatTokens(ctxTokens)}</span>
        <span className="res-col-gutter" />
      </div>
      {open && !row.remote && (
        <div className="res-procs">
          {procs.length === 0 && reliquatProcs.length === 0 && <div className="res-procs-empty">No live processes.</div>}
          {procs.map((p) => (
            <div key={p.pid} className="res-proc">
              <span className="res-proc-comm">{p.comm}</span>
              <span className="res-cell dim">{p.pid}</span>
              <span className="res-cell">{formatCpu(p.cpuPct)}</span>
              <span className="res-cell">{formatBytes(p.memBytes)}</span>
            </div>
          ))}
          {row.procCount > procs.length && (
            <div className="res-procs-empty">
              +{row.procCount - procs.length} more (smallest not shown)
            </div>
          )}
          {reliquatProcs.map((p) => (
            <div key={`r${p.pid}`} className="res-proc reliquat" data-res-leftover-pid={p.pid} title="Reliquat — outlived its session or left its process tree; counted in this workspace's memory">
              <span className="res-proc-comm">{'\u26A0'} {p.comm}</span>
              <span className="res-cell dim">{p.pid}</span>
              <span className="res-cell dim">—</span>
              <span className="res-cell" title="RSS of the process (resident set) — not the kernel bill the row's memory shows">{formatBytes(p.rssBytes)} RSS</span>
            </div>
          ))}
          {row.reliquats && row.reliquats.count > reliquatProcs.length && (
            <div className="res-procs-empty">
              +{row.reliquats.count - reliquatProcs.length} more {row.reliquats.count - reliquatProcs.length === 1 ? 'Reliquat' : 'Reliquats'} (smallest not shown)
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** One rolling-limit row inside an account card: label, colored fill, percent
 *  and reset countdown spelled out (the sidebar bars only tooltip these). */
function LimitRow({
  label,
  window: w,
  now,
}: {
  label: string;
  window: UsageWindow;
  now: number;
}) {
  const pct = Math.max(0, Math.min(100, Math.round(w.utilization)));
  return (
    <Meter
      label={label}
      pct={pct}
      text={`${pct}%`}
      fill={severityVar(pct)}
      detail={formatResetsIn(w.resetsAt, now)}
    />
  );
}

/** Free space per filesystem (issue #87).
 *
 *  EXPORTED, and separate from ResourcesView, on purpose: ResourcesView takes
 *  no props and pulls its whole world from the store plus an IPC sample, so a
 *  warning-state assertion against it could only be made by stubbing that
 *  world — i.e. by asserting against my own stub. This component takes the
 *  volumes as a prop, so a rig can render the REAL component with a REAL
 *  full-volume reading and screenshot the result. Both arms (warning and
 *  normal) differ only in the input.
 *
 *  It renders a level even when every volume is healthy; the WARNING chrome
 *  (badge, colour, the do-not-delete note) appears only when a volume actually
 *  breaches the policy — see scripts/verify-disk-guard-ui.mjs, which drives
 *  both arms so "renders the warning" is distinguishable from "always renders
 *  the warning".
 */
export function FreeSpaceSection({ volumes }: { volumes: VolumeStat[] }) {
  const volumesLevel: DiskLevel = worstLevel(volumes);
  return (
    <section className="res-section" data-disk-level={volumesLevel}>
      <div className="res-section-title">
        Free space
        {volumesLevel !== 'ok' && (
          <span
            className={`res-disk-badge res-disk-badge-${volumesLevel}`}
            data-testid="disk-warning-badge"
          >
            {volumesLevel === 'critical' ? 'critically low' : 'low'}
          </span>
        )}
      </div>
      <div className="res-disk res-volumes">
        {volumes.length === 0 ? (
          // Never render this as "fine". No volumes means statfs gave us
          // nothing, which is an UNMEASURED state, not a healthy one.
          <div className="res-disk-note">free space unmeasured on this platform</div>
        ) : (
          volumes.map((v) => {
            const level = classifyVolume(v);
            const usedPct =
              v.totalBytes > 0 ? ((v.totalBytes - v.freeBytes) / v.totalBytes) * 100 : 0;
            return (
              <div
                key={v.deviceId + v.path}
                className="res-disk-row"
                data-volume-level={level}
                data-volume-path={v.path}
                title={`${v.path} — ${formatBytes(v.freeBytes)} free of ${formatBytes(v.totalBytes)}`}
              >
                <span className="res-disk-label">{v.label}</span>
                <div className="usage-bar-track">
                  <div
                    className="usage-bar-fill"
                    style={{
                      width: `${Math.min(100, usedPct)}%`,
                      background:
                        level === 'critical'
                          ? 'var(--red)'
                          : level === 'warn'
                            ? 'var(--yellow)'
                            : 'var(--accent-2)',
                    }}
                  />
                </div>
                <span className="res-cell">{formatBytes(v.freeBytes)} free</span>
              </div>
            );
          })
        )}
        {volumesLevel !== 'ok' && (
          <div className="res-disk-note res-disk-note-warn">
            Orchestra does not auto-delete anything — another agent's rig may live on
            a full mount. Free space yourself.
          </div>
        )}
      </div>
    </section>
  );
}

/** The Agents table: per-workspace rows (PTY sessions + keeper-hosted structured agents + container-only workspaces, D-pick4 A), the login PTYs, and the dim unattributed-containers line.
 *  Exported so the screenshot gate renders the REAL markup against the REAL stylesheet. */
export function AgentsTable({
  rows,
  loginSessions,
  traceOf,
  diskOf,
  ctxOf,
  accountLabelFor,
  warning,
  leftoversLine = null,
  capLine = null,
  browsersOf,
  capLevels = null,
}: {
  rows: AgentRow[];
  loginSessions: SessionResourceStat[];
  traceOf: (row: AgentRow) => number[];
  diskOf: (row: AgentRow) => number | undefined;
  ctxOf: (row: AgentRow) => number | undefined;
  accountLabelFor: (row: AgentRow) => string | null;
  warning: string | null;
  /** #328: the dim « Reliquats not tracked … » line (null = nothing to say). Optional so older callers keep compiling. */
  leftoversLine?: string | null;
  /** #323: the dim « N capped members · closest: … » line (null = no member runs under a cap). */
  capLine?: string | null;
  /** #331 (D-Q4 A'): the row's « 🌐 N arrêtés » chip — asked of rows that EXIST only, never creates one. */
  browsersOf?: (row: AgentRow) => BrowserChip | null;
  /** #323: the Garde mémoire cap levels NOW (null = an older main): the bar marks the soft level and the tooltip says when a member started under others. */
  capLevels?: { softGb: number; hardGb: number } | null;
}) {
  return (
    <>
          {rows.length === 0 && (
            <div className="res-empty">
              No agent processes right now — send a message in a workspace’s
              Agent view and its agent will appear here.
            </div>
          )}
          {rows.length > 0 && (
            <div className="res-table">
              <div className="res-table-head">
                <span />
                <span>workspace</span>
                <span>sessions</span>
                <span className="res-col-trace">trace · 3m</span>
                <span>cpu</span>
                <span>memory</span>
                <span className="res-col-procs">procs</span>
                <span className="res-col-disk">disk</span>
                <span className="res-col-ctx">ctx</span>
                <span className="res-col-gutter" />
              </div>
              {rows.map((row) => (
                <AgentRowView
                  key={row.key}
                  row={row}
                  trace={traceOf(row)}
                  diskBytes={diskOf(row)}
                  ctxTokens={ctxOf(row)}
                  accountLabel={accountLabelFor(row)}
                  browsers={browsersOf ? browsersOf(row) : null}
                  capLevels={capLevels}
                />
              ))}
              {loginSessions.map((s) => (
                <div key={s.ptyId} className="res-agent-row static">
                  {/* A login session is a live PTY by definition — it only
                      appears in this list while the process exists — so the
                      spinner is literal here, not decorative. */}
                  <WorkspaceStatusGlyph
                    status="running"
                    hibernated={false}
                    unread={false}
                    title="Account login session is running"
                  />
                  <span className="res-agent-name">
                    <span className="res-agent-branch">login</span>
                    <span className="res-agent-sub">{s.ptyId.slice('account-login:'.length)}</span>
                  </span>
                  <SessionChips sessions={[s]} />
                  <span className="res-col-trace" />
                  <CpuCell pct={s.cpuPct} />
                  <span className="res-cell">{formatBytes(s.memBytes)}</span>
                  <span className="res-cell dim res-col-procs">{s.procCount}</span>
                  <span className="res-cell dim res-col-disk">—</span>
                  <span className="res-cell dim res-col-ctx">—</span>
                  <span className="res-col-gutter" />
                </div>
              ))}
            </div>
          )}
          {warning && (
            <div className="res-unattributed" role="note" data-res-unattributed="">
              {warning}
            </div>
          )}
          {leftoversLine && (
            <div className="res-reliquats-note" role="note" data-res-leftovers-note="">
              {leftoversLine}
            </div>
          )}
          {capLine && (
            <div className="res-cap-note" role="note" data-res-cap-note="">
              {capLine}
            </div>
          )}
    </>
  );
}

export function ResourcesView() {
  const setPage = useStore((s) => s.setPage);
  const workspaces = useStore((s) => s.workspaces);
  const sizes = useStore((s) => s.sizes);
  const contextTokens = useStore((s) => s.contextTokens);
  const accounts = useStore((s) => s.accounts);
  const accountUsage = useStore((s) => s.accountUsage);
  const globalUsage = useStore((s) => s.globalUsage);
  const workspaceAccounts = useStore((s) => s.workspaceAccounts);

  const [snap, setSnap] = useState<ResourceSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // CPU traces per workspace (plus the '__total__' fleet trace), kept in a ref
  // so a tick appends without re-creating the map. The setSnap that follows
  // every append is what re-renders the sparklines.
  const histRef = useRef<Map<string, number[]>>(new Map());

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const push = (key: string, v: number) => {
      const h = histRef.current;
      const arr = h.get(key) ?? [];
      arr.push(v);
      if (arr.length > HISTORY_LEN) arr.splice(0, arr.length - HISTORY_LEN);
      h.set(key, arr);
    };
    const tick = async () => {
      try {
        const s = await window.orchestra.sampleResources();
        if (stopped) return;
        const byWs = new Map<string, number>();
        let total = 0;
        for (const sess of s.sessions) {
          if (sess.remote) continue;
          total += sess.cpuPct;
          const k = sess.workspaceId ?? sess.ptyId;
          byWs.set(k, (byWs.get(k) ?? 0) + sess.cpuPct);
        }
        push('__total__', total);
        // Keys with no live session this tick decay to 0 so a stopped agent's
        // trace visibly flatlines instead of freezing at its last value.
        for (const key of histRef.current.keys()) {
          if (key !== '__total__' && !byWs.has(key)) push(key, 0);
        }
        for (const [k, v] of byWs) push(k, v);
        setNow(Date.now());
        setSnap(s);
      } catch {
        /* main busy or shutting down — skip this tick */
      }
    };
    const start = () => {
      if (timer) return;
      void tick();
      timer = setInterval(() => void tick(), SAMPLE_MS);
    };
    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') start();
      else stop();
    };
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Esc closes the page (same affordance as the ✕ button).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPage('workspaces');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPage]);

  const live = workspaces.filter((w) => !w.archived);
  const wsById = new Map(live.map((w) => [w.id, w]));
  const nameById = new Map(workspaces.map((w) => [w.id, spaceLabel(w)])); // archived ones too: a Reliquat-only row of an archived workspace reads its branch, not a raw id

  // Group the sampled sessions into per-workspace rows + login PTYs. #293: each owning row's memory figure includes its attributed containers (ONE figure, no new element).
  const grouped = groupSnapshot(snap); // sessions + container accounting (#293) + member scope report (#328: a tracked member's row reads its scope, + its Reliquat chip / scope-only row)
  const loginSessions: SessionResourceStat[] = grouped.login;
  const rows: AgentRow[] = grouped.rows.map((g) => ({ ...g, ws: wsById.get(g.key) ?? null, fallbackName: nameById.get(g.key) ?? g.key }));

  const agentCpu = rows.filter((r) => !r.remote).reduce((n, r) => n + r.cpuPct, 0);
  const agentMem = rows.reduce((n, r) => n + (r.remote ? (r.browser?.bytes ?? 0) : r.memBytes), 0); // #394: a sandbox workspace's tab renderers are local memory — its row has no figure, its chip does
  const agentProcs = rows.filter((r) => !r.remote).reduce((n, r) => n + r.procCount, 0);
  const appMem = appMemoryExcludingTabs(snap?.app ?? [], snap?.browserTabs); // #394: the tab renderers billed to a workspace row are in Agent memory, not counted again here
  const appCpu = (snap?.app ?? []).reduce((n, p) => n + p.cpuPct, 0);
  const worktreeBytes = live.reduce((n, w) => n + (sizes[w.id] ?? 0), 0);
  const agentCount = rows.filter((r) => r.sessions.some((s) => s.kind === 'sdk')).length; // the Agent view's keeper-hosted session IS the live agent (#231: no agent-kind PTY exists any more) — the tile agrees with the table

  const appTypeLabel = (t: string): string => {
    switch (t) {
      case 'Browser':
        return 'Main process';
      case 'Tab':
        return 'Renderer';
      case 'GPU':
        return 'GPU';
      default:
        return t;
    }
  };

  // Account cards: every configured login + the default one, hottest first,
  // each with the workspaces currently pinned to it.
  const wsByAccount = new Map<string | null, Workspace[]>();
  for (const w of live) {
    const acc = workspaceAccounts[w.id]?.accountId ?? null;
    const list = wsByAccount.get(acc);
    if (list) list.push(w);
    else wsByAccount.set(acc, [w]);
  }
  interface Card {
    key: string;
    label: string;
    fiveHour: UsageWindow | null;
    sevenDay: UsageWindow | null;
    fable: UsageWindow | null;
    extraUtilization: number | null;
    /** #766: « via gateway · … » instead of a gateway's upstream bars. */
    gateway: string | null;
    fetchedAt: number;
    expired: boolean;
    error: UsageErrorKind | null | 'pending';
    workspaces: Workspace[];
    hotness: number;
  }
  const cards: Card[] = [];
  for (const a of accounts) {
    const u = accountUsage[a.id];
    cards.push({
      key: a.id,
      label: a.label,
      fiveHour: u?.data?.fiveHour ?? u?.pool?.best?.fiveHour ?? null,
      sevenDay: u?.data?.sevenDay ?? u?.pool?.best?.sevenDay ?? null,
      fable: u?.data?.fable ?? null,
      extraUtilization: u?.data?.extraUtilization ?? null,
      gateway: u?.gateway ? gatewayText(u) : null,
      fetchedAt: u?.fetchedAt ?? 0,
      expired: !!u?.expired,
      error: u ? (u.data ? null : u.errorKind) : 'pending',
      workspaces: wsByAccount.get(a.id) ?? [],
      hotness: u?.data
        ? Math.max(
            u.data.fiveHour.utilization,
            u.data.sevenDay.utilization,
            u.data.fable?.utilization ?? 0,
          )
        : -1,
    });
  }
  cards.push({
    key: '__default__',
    label: 'default',
    fiveHour: globalUsage?.fiveHour ?? null,
    sevenDay: globalUsage?.sevenDay ?? null,
    fable: globalUsage?.fable ?? null,
    extraUtilization: globalUsage?.extraUtilization ?? null,
    gateway: null,
    fetchedAt: globalUsage?.fetchedAt ?? 0,
    expired: false,
    error: globalUsage ? null : 'pending',
    workspaces: wsByAccount.get(null) ?? [],
    hotness: globalUsage
      ? Math.max(
          globalUsage.fiveHour.utilization,
          globalUsage.sevenDay.utilization,
          globalUsage.fable?.utilization ?? 0,
        )
      : -1,
  });
  cards.sort((a, b) => b.hotness - a.hotness);

  const disk = snap?.disk ?? null;
  const diskItems: Array<{ label: string; bytes: number | null; note?: string }> = [
    {
      label: 'Worktrees',
      bytes: worktreeBytes || null,
      note: 'apparent size — reflinked extents may be shared',
    },
    { label: 'Scratch sessions', bytes: disk?.scratchBytes ?? null },
    { label: 'Terminal logs', bytes: disk?.logsBytes ?? null },
    { label: 'Sandbox backups', bytes: disk?.backupsBytes ?? null },
    { label: 'Events spool', bytes: disk?.eventsBytes ?? null },
  ];
  const diskMax = diskItems.reduce((m, d) => Math.max(m, d.bytes ?? 0), 0);

  // FREE space per filesystem (issue #87). Distinct from `disk` above, which
  // is Orchestra's own USED footprint: a machine can have Orchestra using
  // 200 MB while the tmpfs it writes rigs into is at 100%, which is exactly
  // the incident this section exists to surface.
  const volumes = snap?.volumes ?? [];

  const memPctOfSystem = snap ? ((agentMem + appMem) / snap.memTotalBytes) * 100 : 0;
  const accountLabelFor = (row: AgentRow): string | null =>
    row.ws ? workspaceAccounts[row.ws.id]?.label ?? null : null;

  return (
    <div className="res-page" role="region" aria-label="Resources">
      <div className="res-header">
        <h2>Resources</h2>
        <span className="res-live" title={`Sampled every ${SAMPLE_MS / 1000}s while this page is open`}>
          <span className="res-live-dot" aria-hidden="true" />
          {snap ? 'live' : 'sampling…'}
        </span>
        <button
          className="res-close"
          onClick={() => setPage('workspaces')}
          title="Back to workspaces (Esc)"
          aria-label="Close the Resources page"
        >
          ×
        </button>
      </div>
      <div className="res-scroll">
        <div className="res-tiles">
          <div className="res-tile res-tile-cpu">
            <div className="res-tile-label">Agent CPU</div>
            <div className="res-tile-value">
              {formatCpu(agentCpu)}
            </div>
            <div className="res-tile-sub">{snap?.cpuCores ?? '—'} cores available</div>
            <div className="res-tile-spark">
              <Spark values={histRef.current.get('__total__') ?? []} width={180} height={30} />
            </div>
          </div>
          <div className="res-tile">
            <div className="res-tile-label">Agent memory</div>
            <div className="res-tile-value">{formatBytes(agentMem)}</div>
            <div className="res-tile-sub">{agentProcs} processes</div>
          </div>
          <div className="res-tile">
            <div className="res-tile-label">App memory</div>
            <div className="res-tile-value">{formatBytes(appMem)}</div>
            <div className="res-tile-sub">Electron · {formatCpu(appCpu)} CPU</div>
          </div>
          <div className="res-tile">
            <div className="res-tile-label">Worktrees on disk</div>
            <div className="res-tile-value">{formatBytes(worktreeBytes || null)}</div>
            <div className="res-tile-sub">{live.filter((w) => sizes[w.id] != null).length} worktrees</div>
          </div>
          <div className="res-tile">
            <div className="res-tile-label">Live agents</div>
            <div className="res-tile-value">{agentCount}</div>
            <div className="res-tile-sub">{memPctOfSystem >= 0.5 ? `${memPctOfSystem.toFixed(1)}% of system RAM` : 'idle'}</div>
          </div>
        </div>

        <section className="res-section">
          <div className="res-section-title">Agents</div>
          <AgentsTable
            rows={rows}
            loginSessions={loginSessions}
            traceOf={(row) => histRef.current.get(row.key) ?? []}
            diskOf={(row) => (row.ws ? sizes[row.ws.id] : undefined)}
            ctxOf={(row) => (row.ws ? contextTokens[row.ws.id] : undefined)}
            accountLabelFor={accountLabelFor}
            warning={unattributedWarning(snap?.containers)}
            leftoversLine={leftoversNote(snap?.members)}
            capLine={capSummaryLine(rows.map((r) => ({ key: r.key, name: r.ws ? spaceLabel(r.ws) : r.fallbackName, cap: r.cap, room: r.room })))}
            capLevels={snap?.capLevels ?? null}
            browsersOf={(row) => browsersChipFor(snap?.browserReliquats, row)}
          />
        </section>

        <section className="res-section">
          <div className="res-section-title">App processes</div>
          <div className="res-table res-table-app">
            <div className="res-table-head">
              <span>process</span>
              <span>pid</span>
              <span>cpu</span>
              <span>memory</span>
            </div>
            {(snap?.app ?? [])
              .slice()
              .sort((a, b) => b.memBytes - a.memBytes)
              .map((p) => (
                <div key={p.pid} className="res-app-row">
                  <span className="res-cell">
                    {appTypeLabel(p.type)}
                    {snap?.browserTabs?.attributedPids.includes(p.pid) && <span className="dim" data-res-app-tab="" title="A browser tab's renderer — its memory is counted in the owning workspace's row, not in App memory"> · tab</span>}
                  </span>
                  <span className="res-cell dim">{p.pid}</span>
                  <span className="res-cell">{formatCpu(p.cpuPct)}</span>
                  <span className="res-cell">{formatBytes(p.memBytes)}</span>
                </div>
              ))}
          </div>
        </section>

        <section className="res-section">
          <div className="res-section-title">Token usage by login</div>
          <div className="res-cards">
            {cards.map((c) => (
              <div key={c.key} className="res-account-card">
                <div className="res-account-head">
                  <span className="res-account-name" style={{ color: loginColor(c.label) }}>
                    {c.label}
                  </span>
                  {c.error === 'pending' && <span className="res-account-note">fetching…</span>}
                  {c.error && c.error !== 'pending' && (
                    <span className="res-account-note err">{usageErrorText(c.error)}</span>
                  )}
                  {c.gateway && <span className="res-account-note">{c.gateway}</span>}
                  {!c.error && c.expired && <span className="res-account-note err">token expired</span>}
                  {!c.error && c.fetchedAt > 0 && (
                    <span className="res-account-note">{formatUpdatedAgo(c.fetchedAt, now)}</span>
                  )}
                </div>
                {c.fiveHour && <LimitRow label="5h" window={c.fiveHour} now={now} />}
                {c.sevenDay && <LimitRow label="7d" window={c.sevenDay} now={now} />}
                {c.fable && <LimitRow label="fable" window={c.fable} now={now} />}
                {c.extraUtilization !== null && (
                  <Meter
                    label="extra"
                    pct={c.extraUtilization}
                    text={`${Math.round(c.extraUtilization)}%`}
                    fill={severityVar(c.extraUtilization)}
                    detail="pay-as-you-go pool"
                  />
                )}
                <div className="res-account-ws">
                  {c.workspaces.length === 0
                    ? 'no workspaces'
                    : `${c.workspaces.length} workspace${c.workspaces.length === 1 ? '' : 's'}: ` +
                      c.workspaces
                        .slice(0, 3)
                        .map((w) => spaceLabel(w))
                        .join(', ') +
                      (c.workspaces.length > 3 ? ` +${c.workspaces.length - 3} more` : '')}
                </div>
              </div>
            ))}
          </div>
        </section>

        <FreeSpaceSection volumes={volumes} />

        <section className="res-section">
          <div className="res-section-title">Orchestra data on disk</div>
          <div className="res-disk">
            {diskItems.map((d) => (
              <div key={d.label} className="res-disk-row" title={d.note}>
                <span className="res-disk-label">{d.label}</span>
                <div className="usage-bar-track">
                  <div
                    className="usage-bar-fill"
                    style={{
                      width: diskMax > 0 && d.bytes ? `${(d.bytes / diskMax) * 100}%` : '0%',
                      background: 'var(--accent-2)',
                    }}
                  />
                </div>
                <span className="res-cell">{formatBytes(d.bytes)}</span>
              </div>
            ))}
            {disk && (
              <div className="res-disk-note">
                directories measured {formatUpdatedAgo(disk.measuredAt, now)}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
