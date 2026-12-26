import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentQueuedPrompt } from '../../../shared/types';
import { digestQueuedPrompt, type QueuedPromptDigest, type QueuedPromptKind } from '../../../shared/queued-prompt-digest';

/** The waiting tray — messages sent and not yet read by the agent, between the transcript and the composer (#1214).
 *
 *  Why a dedicated strip rather than ghost bubbles in the transcript: the
 *  transcript SCROLLS, so a waiting message can sit off-screen exactly when the
 *  user wants to cancel it (measured on the UI prototype — the third of three
 *  queued messages was already out of view). Docked above the composer, it is
 *  always visible and always the same distance from the send button.
 *
 *  A message leaves the list when the agent reads it and then appears in the conversation. Edit and cancel can lose
 *  that race: the tray says so and never sends the text a second time.
 *
 *  One line per message: a Slack request or a wake order carries paragraphs written
 *  for the agent, which filled the pane. The row shows the digest; a click opens it. */
export interface QueueTrayProps {
  queued: AgentQueuedPrompt[];
  /** False = already read: it could not be taken back. */
  onRemove: (id: string) => Promise<boolean>;
  /** False = already read: nothing was sent. */
  onEdit: (id: string, text: string) => Promise<boolean>;
}

/** The row being edited. `read` = the agent got the original first: the draft stays, nothing is sent. */
interface Editing {
  id: string;
  original: string;
  draft: string;
  read: boolean;
}

export const READ_CANCEL_NOTICE = 'The agent already read this message, so it could not be cancelled.';
export const READ_EDIT_NOTICE = 'The agent already read this message. Your edit was not sent.';

export function QueueTray({ queued, onRemove, onEdit }: QueueTrayProps) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const sending = useRef(false);
  // The edited message may leave the list while the editor is open: its row stays, under the same key.
  const gone = editing && !queued.some((q) => q.id === editing.id);
  const rows: AgentQueuedPrompt[] = gone ? [...queued, { id: editing.id, text: editing.original, typedByUser: true }] : queued;
  const read = gone || editing?.read === true;
  if (rows.length === 0 && !notice) return null;

  const commit = async (): Promise<void> => {
    if (!editing || sending.current || read) return;
    const text = editing.draft.trim();
    // An empty edit is a cancel-by-clearing; treat it as a no-op instead of sending an empty turn.
    if (!text || text === editing.original) return setEditing(null);
    sending.current = true;
    try {
      if (await onEdit(editing.id, text)) setEditing(null);
      else setEditing((e) => (e ? { ...e, read: true } : e));
    } finally {
      sending.current = false;
    }
  };

  const remove = async (id: string): Promise<void> => {
    setNotice(null);
    if (!(await onRemove(id))) setNotice(READ_CANCEL_NOTICE);
  };

  return (
    <div className="av-queue" role="region" aria-label="Waiting messages">
      <div className="av-queue-head">
        <span className="av-queue-count">{queued.length} waiting</span>
        {queued.length > 0 && <span className="av-queue-sub">→ the agent reads them as soon as its running tools finish</span>}
      </div>
      {(notice || read) && (
        <div className="av-queue-notice" role="status">
          <span>{read ? READ_EDIT_NOTICE : notice}</span>
          <button
            type="button"
            className="av-queue-btn"
            onClick={() => {
              setNotice(null);
              if (read) setEditing(null);
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      <div className="av-queue-list">
        {rows.map((q, i) => (
          <QueueRow
            key={q.id}
            entry={q}
            index={i}
            draft={editing?.id === q.id ? editing.draft : null}
            gone={!!gone && editing?.id === q.id}
            onStartEdit={() => setEditing({ id: q.id, original: q.text, draft: q.text, read: false })}
            onDraft={(draft) => setEditing((e) => (e && e.id === q.id ? { ...e, draft } : e))}
            onCommit={() => void commit()}
            onClose={() => setEditing(null)}
            onRemove={(id) => void remove(id)}
          />
        ))}
      </div>
    </div>
  );
}

const ICONS: Record<QueuedPromptKind, string> = {
  slack: 'M6 2v12M10 2v12M2 6h12M2 10h12',
  fleet: 'M8 2.5a3.5 3.5 0 0 1 3.5 3.5v3l1.2 2H3.3l1.2-2V6A3.5 3.5 0 0 1 8 2.5ZM6.8 13.5h2.4',
  agent: 'M3 3h10v7.5H7L4 13v-2.5H3Z',
  host: 'M8.8 2 4 9h3.4l-.6 5L12 7H8.4Z',
  you: 'M8 8a2.7 2.7 0 1 0 0-5.4A2.7 2.7 0 0 0 8 8ZM3 13.5c.6-2.4 2.5-3.5 5-3.5s4.4 1.1 5 3.5',
};

/** An opened row that is not the user's own text: the content, then the exact prompt on demand. */
function QueueDetail({ digest, raw }: { digest: QueuedPromptDigest; raw: string }) {
  const [full, setFull] = useState(false);
  return (
    <div className="av-queue-detail">
      {full ? (
        <pre className="av-queue-raw">{raw}</pre>
      ) : (
        <>
          {digest.thread.map((m, i) => (
            <div className="av-queue-msg" key={i}>
              <span className="av-queue-msg-who">
                {m.who} {m.time}
              </span>
              <span>{m.text}</span>
            </div>
          ))}
          <div className="av-queue-ask">{digest.title}</div>
        </>
      )}
      {raw !== digest.title && (
        <button className="av-queue-btn av-queue-full" onClick={() => setFull((f) => !f)}>
          {full ? 'Show summary' : 'Show full prompt'}
        </button>
      )}
    </div>
  );
}

function QueueRow({
  entry,
  index,
  draft,
  gone,
  onStartEdit,
  onDraft,
  onCommit,
  onClose,
  onRemove,
}: {
  entry: AgentQueuedPrompt;
  index: number;
  /** Non-null = this row is being edited. */
  draft: string | null;
  /** The message left the list (read) while the editor was open. */
  gone: boolean;
  onStartEdit: () => void;
  onDraft: (text: string) => void;
  onCommit: () => void;
  onClose: () => void;
  onRemove: (id: string) => void;
}) {
  const digest = useMemo(() => digestQueuedPrompt(entry.text, entry.typedByUser), [entry.text, entry.typedByUser]);
  // Your own text opens straight in the editor; anything else opens read-only (Edit still edits the whole prompt).
  const own = digest.kind === 'you';
  const [open, setOpen] = useState(false);
  const editing = draft !== null;
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing) {
      ref.current?.focus();
      ref.current?.select();
    }
  }, [editing]);

  return (
    <div className="av-queue-row" data-queue-index={index} data-gone={gone ? '1' : undefined}>
      {editing ? (
        <textarea
          ref={ref}
          className="av-queue-edit"
          value={draft}
          rows={Math.min(6, Math.max(1, draft.split('\n').length))}
          onChange={(e) => onDraft(e.target.value)}
          onBlur={onCommit}
          onKeyDown={(e) => {
            // Enter commits, Shift+Enter keeps a newline — same contract as the
            // composer, so the muscle memory carries over.
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onCommit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            }
            // Don't let Escape/Enter reach the composer's global handlers (Esc
            // there INTERRUPTS the turn — a brutal outcome for cancelling an edit).
            e.stopPropagation();
          }}
          aria-label={`Edit waiting message ${index + 1}`}
        />
      ) : (
        <button
          type="button"
          className="av-queue-main"
          aria-expanded={own ? undefined : open}
          onClick={() => (own ? onStartEdit() : setOpen((o) => !o))}
          title={own ? 'Click to edit' : open ? 'Close' : 'Click to read'}
        >
          <svg
            className={`av-queue-glyph av-queue-glyph-${digest.kind}`}
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d={ICONS[digest.kind]} />
          </svg>
          <span className="av-queue-source">{digest.source}</span>
          <span className="av-queue-text">{digest.title}</span>
          {digest.meta && <span className="av-queue-meta">{digest.meta}</span>}
        </button>
      )}
      {!gone && (
        <div className="av-queue-actions">
          <button className="av-queue-btn" onClick={onStartEdit} aria-label={`Edit message ${index + 1}`}>
            Edit
          </button>
          <button
            className="av-queue-btn av-queue-icon av-queue-remove"
            onClick={() => onRemove(entry.id)}
            title="Cancel this message"
            aria-label={`Cancel message ${index + 1}`}
          >
            ✕
          </button>
        </div>
      )}
      {open && !editing && <QueueDetail digest={digest} raw={entry.text} />}
    </div>
  );
}
