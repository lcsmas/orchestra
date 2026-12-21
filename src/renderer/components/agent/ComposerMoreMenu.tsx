// The « ⋯ » menu closing the composer's control line (#1009): the session-scoped
// controls that are rarely touched (Remote control, the account badge) live
// here instead of taking a slot in the line.
import React from 'react';

export function ComposerMoreMenu({
  live,
  children,
}: {
  /** Something inside is ON (Remote control connected): the trigger carries a
   *  dot, and the menu opens when it turns on so its panel is not hidden. */
  live?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  const rootRef = React.useRef<HTMLSpanElement | null>(null);

  const wasLive = React.useRef(!!live);
  React.useEffect(() => {
    if (live && !wasLive.current) setOpen(true);
    wasLive.current = !!live;
  }, [live]);

  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <span className="av-more" ref={rootRef}>
      <button
        type="button"
        className="av-more-trigger"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label="More session controls"
        title="Remote control · account"
        data-live={live ? '1' : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="3.5" cy="8" r="1.3" />
          <circle cx="8" cy="8" r="1.3" />
          <circle cx="12.5" cy="8" r="1.3" />
        </svg>
      </button>
      {/* Kept mounted while closed: Remote control owns live state in there. */}
      <div className="av-more-menu" hidden={!open}>
        {children}
      </div>
    </span>
  );
}
