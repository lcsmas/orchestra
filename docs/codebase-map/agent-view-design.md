# Agent-view design system

Styling for the structured (SDK-driven) agent view. FOUR cascade layers in
`src/renderer/`, imported in this order in `main.tsx` (**last wins**):

1. `agent-view-defaults.css` (A3) — component structural defaults
2. `agent-view-structure.css` (A2) — view layout / DOM scaffolding
3. `agent-view-theme.css` (A5) — the design system: tokens + visual language
4. `agent-view-flat.css` — the FLAT (Claude-Code-desktop) finish: strips the
   remaining hardcoded "glass" (gradient sheens, `backdrop-filter` blurs,
   gradient buttons, the green user-pill gradient) that don't route through the
   theme's now-transparent `--av-glow` / `--av-highlight` tokens. Unconditional
   on `.av-view` — no variant attribute.

The components (`StructuredView.tsx` + `components/agent/*.tsx`) stamp `av-*`
classes; the theme layer keys on those real classes and supersedes the two
structural layers. Everything extends Orchestra's existing token system
(`styles.css`) — it does not introduce a competing look.

## Flat, matte finish (no glass)

The view is a **flat matte document**, like the Claude Code desktop app — solid
surfaces, thin solid borders, **no blur, no glow, no gradient sheen**. The base
theme delivers most of this by setting `--av-glow` and `--av-highlight` to
`transparent` (so every rule referencing them collapses to nothing); the
`agent-view-flat.css` layer removes the rest, which was hardcoded. The canvas
(`--av-surface`) is a raised warm-neutral dark (`#1a1f26`) that sits a step
ABOVE the app's darkest `--bg`, so the transcript reads as a lifted panel over
the sidebar rather than a black void. Assistant responses are plain full-width
prose (no rail spine); user turns are a quiet neutral right-aligned pill; tool
runs collapse to a muted one-line summary.

> Companion to `docs/plans/sdk-structured-agent-view.md` (Phase 5). The theme
> file's header comment carries the design thesis (the **turn rail** signature).

## Inks and reading settings

Picked from the prototype branch `prototype/transcript-inks` (variant C4). Agent prose uses **five inks, one job
each**, so emphasis is a luminance step and colour means something: `--av-ink-body` (the running text of
`.av-message-assistant`, a step softer than `--av-text`), `--av-ink-strong` (bold, headings, table headers — full
white), `--av-ink-code` (inline code, on a 10% chip of its own hue, no border), `--av-assistant` (links, no
underline until hover) and `--av-text-dim` (second-rank text: quotes, the « → » sub-line). Dark and light values
live in the two `.av-view` token blocks of `agent-view-theme.css`; every dark ink is ≥ 5.4:1 on `--av-surface`.

**The « → » sub-line.** `arrowSublines` (`src/shared/markdown-arrows.ts`, unit-tested) turns the indented « → »
line of a list item into a quote inside the item — fence-aware, list items only — and `MarkdownView.tsx` applies
it to each block's source; `.av-md li > .av-md-quote` styles it as a dim sub-line.

**Two settings, in the sidebar's « Aa » window** (`SidebarAppearanceSettings.tsx`, section « Conversation »):
text size (12–17px, default 14) and column width (600–1550px, or Full = the default). `transcript-density.ts`
mirrors `sidebar-density.ts` (localStorage `orchestra.transcriptDensity`, clamp + snap, unit-tested);
`StructuredView.tsx` puts `--av-prose` / `--av-col` inline on `.av-view`, read by `.av-message`, `.av-md`
(font-size) and `.av-message-list-inner` (max-width, centred). Headings and tables are sized in `em` so they
follow the setting (a fixed-px h3 was smaller than 16px prose).

**Markdown rendering rules worth knowing:** `.av-md em` re-enables `font-synthesis: style` (the app sets `none`
and Geist has no italic face — emphasis rendered upright); `.av-md img` is bounded to the lane; remark's
« Footnotes » heading is visually hidden. `splitMarkdownBlocks` (`src/shared/markdown-blocks.ts`) keeps a list's
continuation (indented paragraph, fenced block, the next item of a loose list) in the list's block, and a finished
text holding a reference/footnote definition renders as ONE block — split apart, the step's code block left its
item, a nested fence showed its backticks, and `[text][ref]` stayed raw.

## Theming — dark unconditional, light explicit

Dark is the UNCONDITIONAL default and matches the app exactly. The OS
preference (`prefers-color-scheme`) is deliberately **not** consulted — the
surrounding chrome is dark-only, and the OS route put a white transcript inside
dark chrome on OS-light machines (caught in a headless verification run, which
reports light). Light applies ONLY when `.av-view` / an ancestor carries
`data-agent-theme="light"` — the hook a future settings toggle sets. There is
no writer today. `agent-theme.ts`'s `useAgentTheme` hook watches the same
attribute (MutationObserver) and switches the Shiki code theme between
dark/light live.

What we adopted from **Claude Code desktop** is its TYPE and LAYOUT, not its
palette: prose at the human's text-size setting (14px by default — see **Inks and reading settings**), generous line-height; **code content uses
a system mono stack** (`--av-mono`, claude.ai ships no custom mono) while chrome
microlabels keep JetBrains (`--font-mono`); framed/striped GFM tables; the card
rhythm. Prose stays **Inter** (we do not bundle Anthropic Sans).

The SURFACE colours stay **Orchestra dark** on purpose — the `--av-text*`,
`--av-hairline*` and accent tokens are pinned to the app's global `--text` /
`--accent` family (`styles.css`), so the transcript blends with the surrounding
chrome (sidebar/toolbar) instead of reading as a separate warm surface. The
canvas `--av-surface` is the one deliberate exception: it's a raised `#1a1f26`
(a step lighter than `--bg`) rather than the app's darkest surface, chosen so
the pane doesn't read as a black void beside the sidebar. (An earlier pass used
CC's warm greige `#262624` + clay accent; that made the transcript disagree with
Orchestra's cool blue-black chrome, so it was reverted to the app palette while
keeping all the type/layout work.) Light is Orchestra's cool light, an internal
opt-in matching the app.

All colours are `--av-*` tokens defined on `.av-view`. **Reference the tokens,
never raw hex.** Roles: `--av-surface{,-raised,-sunken,-overlay}`,
`--av-hairline{,-strong,-faint}`, `--av-highlight` (inset top sheen — now
`transparent` for the flat finish), `--av-text{,-dim,-faint}`, conversation hues
`--av-{assistant,thinking,tool,tool-active,user,task}`, states
`--av-{add,remove,error,warn}` (+ `-bg`), `--av-code-{bg,border}`, `--av-glow`
(live-edge halo — now `transparent` for the flat finish), `--av-focus-{border,ring}`,
motion `--av-ease{,-out}`, type `--av-fs-*` / `--av-lh-prose` / `--av-measure` /
`--av-mono` (code stack), `--av-radius-xl` (composer field / dialog).

### The live edge (signature)

While the agent works, the view breathes: the streaming/thinking message's rail
glows (`av-breathe` on the `::before` rail, keyed off `:has(.av-cursor)` /
`:has(.av-thinking)`), "Thinking…"/"Working…" shimmer (`av-shimmer`,
background-clip text), the running tool card's accent-tinted border/icon, and the
enabled interrupt dot pulses (`av-pulse`) — tool rows and tool cards carry no
status dot of their own. Turn end goes still. Row entrance (`av-enter`) animates
ONLY `.av-row:last-child` — a virtualized remount mid-list must not replay it.
All of it sits behind `prefers-reduced-motion` guards.

### No Monaco (removed)

Monaco was removed from the app entirely. It was the single heaviest thing the
structured view mounted (a full `DiffEditor` per default-open Edit/Write card)
and the dominant driver of the GPU-process-crash black screen. `ToolDiff` now
renders a one-line summary (path · kind · +added/−removed); code blocks use
**Shiki** (static highlighted HTML). The Diff tab was removed too; change size
still surfaces as `+N −M` badges on the sidebar rows. Inter is self-hosted (`assets/fonts/InterVariable*.woff2`) — no Google Fonts
links.

### Scrollbar

The app hides scrollbars globally; `.av-message-list` opts back in with a slim
track-less native thumb (the terminal's gutter-free thumb is TSX-synced; here a
native 10px gutter is invisible inside the centered column). Long tool-output
wells (`av-tool-bash-out` etc., max-height 320px) get an 8px variant.

## The real class contract (enumerated at integration)

Shell (`StructuredView.tsx`): `.av-view` (+`.active`) → `.av-message-list` →
`.av-message-list-inner` → `.av-row`. Composer `.av-composer` >
`.av-composer-field` — **ONE card** holding the input, the control chrome and the
send action, with `.av-strip` beneath it. (It used to be TWO stacked bordered
surfaces: a `.av-deck-bar` row above a separate framed field. The menus govern
the message being composed, so they now share its frame; folding them in also
reclaims a row of vertical height.) The field is a flex **column**:
`.av-composer-stack` (text row — pasted-image strip above `.av-composer-cm`,
the CodeMirror host, and the `bash` chip beside it in bash mode) over
`.av-composer-bar` (control row, separated by a `--av-hairline-faint` top
border).

`.av-composer-bar` holds the docked chrome plus `.av-composer-send`. The chrome
arrives via `SessionControls`, whose `.av-deck-bar` wrapper is now
**`display:contents`** (no border, no background of its own) purely so its
descendants become direct flex items of the bar and can be `order`ed:
**vim chip (0) · menus (2) · remote control (3) · account (4) · interrupt (8) · send (9)**.
Interrupt moved from the leading edge to `order:8`, docked beside send: stop and
send are the two TURN ACTIONS and group at the trailing edge, while the left edge
belongs to the vim mode indicator, which must not shift when a turn starts.
`.av-composer-send` MUST carry `order:9` — it defaults to `order:0`, which
renders it *before* the order:3/4 chips so its `margin-left:auto` consumes free
space at the wrong position and strands the button ~534px short of the card's
right edge (caught by `scripts/verify-composer-card.mjs`; mutation-tested).
Exactly ONE element in the row may own `margin-left:auto` — the send button —
or the free space splits instead of grouping the chips left.

The send button is a **28px icon-only circle**: the `Send`/`Queue`/`Run` wording
the old pill carried now rides on the GLYPH (arrow / queue-return / chevron)
plus `title` + `aria-label`. Dropping the text label is what buys the horizontal
room the docked menus need. Bash mode adds `.av-composer-send-bash` (purple, to
match the card ring) and swaps the menus for `.av-composer-bar-note`.

`.av-strip` (`ContextStrip`) is the caption-weight readout UNDER the card:
worktree folder · cost · context gauge · `.av-strip-branch` (right-docked). It
is a **readout, not a control** — the toolbar's `BranchPicker` stays the single
writer for branch state. The gauge is the same `ContextGauge` re-scaled by
strip-scoped rules (40px bar, `used` label hidden). Stats come from
`StripStats` (`TurnFooter.tsx`), which shares its formatters with the retained
`TurnFooter` (still the error-state renderer).

The gauge is a **button** (`.av-turn-context-btn`, inside `.av-ctx-anchor`)
whenever its reading carries a breakdown, opening the `av-ctx-*` popover
(`ContextBreakdownPanel.tsx`, issue #16): `.av-ctx-panel` (the `.av-rc-panel`
glass language on `--av-*` tokens, `role="dialog"` + `aria-modal` + focus
management — see the a11y note below, `max-height:60vh` with internal scroll) > `.av-ctx-head`/`-title`/`-total` + `.av-ctx-model` >
`.av-ctx-bar` > `.av-ctx-seg{-1..-5}` (segment palette assigned BY RANK, never
by category name — the CLI's names are presentation strings that drift between
versions) > `.av-ctx-legend`/`-row` with `.av-ctx-dot` + `-legend-name`/
`-legend-tokens`/`-legend-pct`, `.av-ctx-free`, then `.av-ctx-section`
(+`-title`/`-count`) > `.av-ctx-list`/`-row` (`-label`/`-meta`/`-tokens`,
`-more` for the "+N more" tail) for memory files / MCP servers / skills /
agents, and a trailing `.av-ctx-deferred` section closed by `.av-ctx-note`.
The button keeps the readout's quiet look — button chrome fully reset, hover
tint + the standard `:focus-visible` ring only. When the reading has NO
breakdown (transcript fallback) the gauge stays a plain `div` with no button
semantics: there is deliberately no empty-state panel.

**The panel is clamped on BOTH axes, and the horizontal clamp is deliberately
not pure CSS** (issue #35). Vertically it stays `max-height:60vh` + internal
scroll, as above. Horizontally, `.av-ctx-panel` is `position:absolute; left:0`
off `.av-ctx-anchor` at a FIXED `width:320px`, so whether it fits depends purely
on where the gauge sits: measured on the built app at the enforced minimum
window (`minWidth:900`, `src/main/index.ts`), dragging the sidebar to its max
(560, clamped in `App.tsx`) put the panel's right edge at 1097.63 against a
900px viewport — 197.63px off-screen. The exact sidebar width at which overflow
BEGINS is **rig-dependent** (it moves with chrome height and font metrics — one
rig measured the last fit at 360, an independent second rig at 350), so treat it
as "the wide end of the sidebar range overflows", never as a constant.

The shift itself is computed by the pure **`computeCtxShift`**
(`src/shared/context-breakdown.ts`, unit-tested in `context-breakdown.test.ts`)
and applied as a `translateX` on `--av-ctx-shift` from a `useLayoutEffect` in
`ContextBreakdownPanel.tsx`. **The math lives in `src/shared/` deliberately**:
a decision sited in the `.tsx` is one `node --test` can never execute (it does
not transform JSX), which is the documented regression this view already had
once — see the `TurnFooter.tsx` comment and `describeContextGauge`. The
component only measures and applies.

The shift is **0px once the panel is clear of the gutter**, so normal placement
is unchanged — though not byte-identical right at the boundary, since the 8px
gutter engages the shift slightly before true overflow (at sidebar=355 the panel
fitted at right=894.4 yet took a 4.49px shift).

Three cheaper fixes were measured and REJECTED — do not "simplify" into them:
`max-width:calc(100vw - 16px)` (what issue #35 itself suggests) is a NO-OP,
because it only binds when `100vw - 16px` < the panel's 320px, which no
reachable width satisfies — the panel is mispositioned, not too wide; a bare
`right:0` flip **re-anchors unconditionally**, moving the panel even where it
already fitted (sidebar=240: left 463.89 → 211.73) — note the left-edge
overflow once cited against it came from forcing the anchor to x=4, which
`SIDEBAR_WIDTH_MIN = 240` makes unreachable, so that reason was wrong even
though the conclusion holds; and `position:fixed` fixes the horizontal axis but
breaks the vertical one, since `bottom:calc(100% + 8px)` then resolves against
the viewport.

**Vertical scroll is proven, not just styled (issue #33).** The `max-height:60vh`
+ `overflow-y:auto` was shipped in #16 but the overflow was never observed (the
gated panel measured ~180px). `context-panel-scroll-screenshot.mjs`
(`test:ctx-scroll-shot` (dropped, #265), headless-sway) drives the real panel with a large
payload (7 categories + 3 memory + 5 MCP servers + 50 skills) and measures the
laid-out DOM: computed `max-height == 60vh`, `scrollHeight > clientHeight`
(content box clamped at the cap), `scrollTop` moves to the true bottom, and the
top-vs-bottom **decoded** PNGs differ (~31.8k px) — the scroll is real in paint,
not a DOM-only claim.

**Dialog a11y is component-enforced (issue #33), matching `AvMenu`'s idiom but at
the stronger `role="dialog"` contract.** `ContextBreakdownPanel.tsx`: the panel
is `tabIndex={-1}` + `aria-modal="true"` and **focuses itself on open**; it
captures the opener (`document.activeElement`, the trigger button focused by the
click) and **restores focus to it on unmount** (= close: Escape, outside-click,
and the toggle all unmount it), guarded by `isConnected`. A **focus trap** on the
capturing `keydown` swallows `Tab`/`Shift+Tab` (the read-only body has no
tabbable descendants, so focus is pinned to the container and cannot fall through
to the composer behind). Escape still `stopPropagation()`s so the composer's own
handler doesn't also fire. The focused dialog shows a visible ring via
`.av-ctx-panel:focus-visible` (`--av-focus-ring`). Source-bound assertions for
all of this live in `context-gauge-render-smoke.mjs` (red-pre/green-post at #33).

**Contrast:** `.av-ctx-section-count` (the count pill) uses `--av-text-dim`, not
`--av-text-faint` — faint on the tinted `--av-code-bg` pill measured 3.34:1 dark
/ 4.11:1 light, both below WCAG AA 4.5:1; `--av-text-dim` clears it (4.53 / 5.67).

The stack holds the pasted-image
strip above `.av-composer-cm`; the column's `gap:4px` is the ONLY vertical space
between thumbnails and text — attachments used to be a `width:100%` wrapping sibling of
the field row, where the row's `align-items:flex-end` mis-stacked the wrapped strip and
the textarea and the parent `gap` double-applied, producing an oversized/odd gap. The
editor **auto-grows natively** — CodeMirror sizes to its content and
`.cm-scroller`'s `max-height: 200px` (set in the editor theme) gives the old
cap-then-scroll behaviour, so the hand-rolled `scrollHeight` autosize effect is
gone. **Pasted images** show as a thumbnail strip inside
the field: `.av-composer-attachments` > `.av-composer-attachment` (img +
`.av-composer-attachment-remove` hover ×). Empty state `.av-empty` >
`.av-empty-{mark,title,desc,hint}` (kbd chips in the hint).

**`.av-composer-field` must stay `position:relative` and must NOT set
`overflow:hidden`** — the skills popover (`.av-ac`, below) is
`position:absolute; bottom:calc(100% + 8px)` and anchors to this box. A later
bare redeclaration of the selector silently dropped `position` and added
`overflow:hidden` for corner-clipping, which positioned the popover against a
distant ancestor AND clipped it out of existence: the autocomplete rendered with
8 rows, a valid rect and `visibility:visible`, yet was invisible and
un-hittable (`elementFromPoint` → null). The card's bottom corners are rounded
by `.av-composer-bar`'s own `border-bottom-{left,right}-radius` instead, so the
parent never needs to clip. Because the rules are order-dependent, the guard is
"no `.av-composer-field` rule may reintroduce `overflow:hidden`".

**The composer's text surface is a CodeMirror 6 editor**
(`components/agent/CmComposer.tsx`), not a textarea. It replaced a
textarea + mirror pair (a textarea cannot style a substring, so `/skill` was
painted by a transparent-text textarea stacked over a mirror div whose text
metrics had to stay byte-identical) and it brings modal (vim) editing.

Only LAYOUT for it lives in CSS (`.av-composer-cm`). Every colour/metric INSIDE
the editor — caret, selection, block cursor, the `:`/`/` panel, search matches —
is set by the `EditorView.theme()` in `CmComposer.tsx`, because CodeMirror
injects its own scoped rules that OUTRANK plain stylesheet declarations. Four
collisions worth knowing, each found by driving it:

- an external `caret-color` is outranked → the caret rendered **black**;
- CM's built-in theme ships
  `.ͼ2.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground`,
  whose child combinators beat a flat selector → visual-mode selections painted
  CM's lavender, or nothing at all without `drawSelection()` (CM otherwise uses
  NATIVE selection, which vim does not drive);
- vim's block cursor lives in its own `.cm-vimCursorLayer` and is hard-coded
  `#ff9696` by a `Prec.highest` theme — it coexists with `drawSelection()`, so
  block cursor and selection are NOT mutually exclusive;
- `.cm-panels` defaults to a LIGHT `#f5f5f5` bar and vim's `.cm-vim-panel` sets
  no colour → the `:`/`/` line rendered as a white slab with black Arial text.
  Fixed with `{ dark: true }` plus explicit panel rules.

**Do not wrap `EditorView.theme()` in `Prec.highest`** — it returns FACET VALUES
(`theme.of`, `darkTheme.of`) alongside its style module, and precedence-wrapping
those stops them registering (this silently dropped `dark: true` and every
`.cm-panels` rule). CSS specificity, not extension precedence, decides these.

**`defaultKeymap` is dropped while vim is on** (a `Compartment` swap; history
stays). It binds ~20 chords vim needs — `Ctrl-b/f/d/o/v/a/e/p/n`, `Mod-[`,
`Mod-]`, `Mod-a/u/y` — so with it loaded `Ctrl+[` never reached vim at all and
`Ctrl+a` moved the cursor instead of incrementing a number. `Ctrl-[` is
additionally claimed at `Prec.highest` and forwarded to vim.

**Vim is ON by default and the composer opens in INSERT.** `vim()` has no
start-in-insert option and initialises in NORMAL, where typing "hello" runs
h/e/l/l/o as COMMANDS (measured: the document became a bare newline and the
keystrokes were swallowed) — unusable for a chat composer. Esc still reaches
NORMAL. The preference persists via `renderer/composer-vim-pref.ts`.

**Esc is context-dependent**: popover open → dismiss; vim INSERT/VISUAL → leave
the mode and do NOT interrupt (so Esc out of muscle memory never kills a running
turn mid-message); otherwise → interrupt the in-flight turn. `Enter` likewise
falls through in vim NORMAL, where it is a motion rather than "send".

**The `.av-composer-vim` chip** (composer bar, `order: 0` — the LEADING edge of
the row, where a mode indicator belongs and where vim's own status line sits) is
both the toggle and the mode readout — `-- INSERT --` / `-- NORMAL --` /
`-- VISUAL --`, coloured by mode, a quiet `vim` when off. It carries **no border, no shadow, no background**: the control
row is flat by contract and `scripts/verify-composer-card.mjs` asserts it (that
check caught both an inherited button shadow and a 1px TRANSPARENT border, since
it keys on `borderTopWidth !== 0px`). The label keeps vim's classic dashed
form so it reads as a mode indicator rather than another label; at ~96px the row
has room for it (measured ~84px of items in a 518px bar).

`window.__cmComposerView` is an E2E seam (like `__orchestraSetState`): CM keeps
no handle to its EditorView on the DOM, so a CDP drive cannot read or reset the
document without it.

**`.av-composer-field` must stay `position:relative` and must NOT set
`overflow:hidden`** — the skills popover (`.av-ac`, below) is
`position:absolute; bottom:calc(100% + 8px)` and anchors to this box. A later
bare redeclaration of the selector silently dropped `position` and added
`overflow:hidden` for corner-clipping, which positioned the popover against a
distant ancestor AND clipped it out of existence: the autocomplete rendered with
8 rows, a valid rect and `visibility:visible`, yet was invisible and
un-hittable (`elementFromPoint` → null). The card's bottom corners are rounded
by `.av-composer-bar`'s own `border-bottom-{left,right}-radius` instead, so the
parent never needs to clip. Because the rules are order-dependent, the guard is
"no `.av-composer-field` rule may reintroduce `overflow:hidden`".

**Token highlight**: `.av-composer-token-skill` (assistant blue) and
`.av-composer-token-bash` (task purple) are applied as CodeMirror DECORATIONS by
`CmComposer.tsx`, reusing the pure tokenizer in
`src/shared/composer-highlight.ts` (`highlightComposer`, unit-tested): only a
LEADING token highlights, and its lookahead guard keeps `/etc/hosts` and
`and/or` unstyled.

Message (`MessageBubble.tsx`): `.av-message` + role `.av-message-{assistant,user,
system,error}`; role microlabel `.av-message-eyebrow` (**"Error" only** now — the
user turn carries NO "You" label, told apart from the agent by bubble shape/tint,
Claude-Code-app style); body `.av-message-text` (**no width cap** — agent prose
fills the full lane width edge-to-edge; `--av-measure` is no longer applied here);
streaming caret `.av-cursor`. Attached user images render in a
`.av-message-images` > `.av-message-image` strip. The **turn rail** is a rounded
role-tinted `::before` spine on `.av-message` (no longer a border). It is now
**hidden on the assistant** too (`.av-message-assistant::before { display:none }`,
`padding-left` reclaimed) — the agent voice reads as plain prose; the blue rail was
noise. The **user** turn also drops the rail (`::before { display:none }`) and renders as a
self-sized, right-aligned, `--av-user`-tinted bubble (`width: fit-content`,
`margin-left:auto`, capped `max-width`). A message with no text and no thinking
renders `null` (no empty stub). The transcript is **full-width**:
`.av-message-list-inner` has `max-width:none` (no narrow centered column), so tool
cards/diffs AND agent prose all span the full lane (the `--av-measure` reading-column
cap on `.av-message-text` was removed — the user wanted output to use the whole
viewport width; `--av-measure` now only bounds the user bubble's fit-content max).
**Time indication** (design exploration
`docs/design-explorations/bubble-timestamps.html`, options A+D): `.av-message-ts`
is a hover-revealed ghost timestamp on every stamped bubble (opacity 0 → 1 on
`.av-message:hover`; left of the user bubble, top-right for assistant/error), and
`.av-turn-divider` (> `.av-turn-divider-label`, day in `<b>`, `.av-turn-divider-gap`)
is a centered hairline above each user turn carrying `HH:MM`, the day when it
changes, and idle gaps ≥ 10 min — content computed by `shared/message-time.ts`,
rendered by `ItemSlot` inside the user turn's row. `.av-turn-divider +
.av-message-user` collapses the bubble's own top margin.
Markdown
(`markdown.tsx`): `.av-md`, `.av-md-{p,h,ul,ol,quote,hr,code-inline,link,strong,em}`.

**Heading scale.** All six levels share the `.av-md-h` class; the size ladder is **tag-qualified**
(`h1.av-md-h` … `h6.av-md-h`) in `agent-view-defaults.css` (bare px sizes) and `agent-view-theme.css` (the real
scale, in `em`: 1.45 / 1.22 / 1.08 / 1 / 0.86 / 0.8, h5–h6 as dimmed uppercase labels). h2 has a plain hairline
under it, h3 a 3px tick via `::before` (the h3 rule is `display:flex` to lay it out); list markers are grey.

Thinking (`ThinkingIndicator.tsx`): `.av-thinking` > `.av-thinking-dots` >
`.av-thinking-dot` ×3 + `.av-thinking-label`. (Indicator, not a text panel —
Phase 0 finding #1: Opus redacts cleartext thinking.)

Collapsible (`Collapsible.tsx` — every tool card wraps one): `.av-collapsible`
(`.av-open`/`.av-closed`) > `.av-collapsible-header` (button) > `.av-caret`
(SVG chevron, `.av-caret-open` rotates it) + `.av-collapsible-title` +
`.av-collapsible-aside`; body `.av-collapsible-body` (conditionally mounted →
entrance-animated, not height-animated). Todo marks are drawn SVGs
(`TodoMark` in ToolCard.tsx), colored via `currentColor` on `.av-todo-mark`.

**Tool lines** (`ToolGroup.tsx`, #374): a run of consecutive `tool` messages — even a single
tool — is ONE compact block `.av-tool-run` of ALWAYS-VISIBLE one-line rows, as on the phone:
`.av-tool-line.av-tool-line-{running|ok|error}` (`data-state`, `data-tool-id`; `.av-open`/`.av-closed`)
> `.av-tool-line-head` (a `<button>`, `aria-expanded`; styled as a plain label — the app's base `button`
rule stamps a drop shadow + hover fill on every `<button>`, so `box-shadow:none` / `:hover{background:none}`
are reset explicitly) > `.av-tool-line-glyph` (14 px, `role="img"` + `aria-label` running/done/failed;
the glyph map is `TOOL_GLYPH` in `src/shared/tool-line.ts` — `…` running, `✓` ok, `✗` failed, the SAME
map the phone page injects) + `.av-tool-line-label` (the phone's label from the SAME `toolLine`:
`Bash · description`, `Edit · dir/file`, `Grep · pattern`, MCP `server.tool`; ellipsised, one line).
Mono, faint at rest; ok glyph `--av-add`, running line `--av-tool-active`, **failed glyph AND label
`--av-error`** (reverses the pre-#374 « a failed run is not red » rule: the phone shows failures at a
glance and so does the desktop now). Click toggles `.av-tool-line-body` holding today's `ToolCard`
(mounted `startOpen`, so the command/output/diff shows at once); a second click unmounts it. NO summary
row (« Used N tools », « Created 5 files »), NO aggregate or per-line ±diff (the diff lives in the opened
Edit/Write card only). The ONLY tool that renders as a standalone always-open card is TodoWrite
(`isStandaloneTool` in `src/shared/agent-render-items.ts`). Gates: `scripts/tool-lines-render-smoke.mjs`
(SSR) + `scripts/e2e-tool-lines.sh` (built app, headless sway, state + pixels + trusted clicks).

**Peer message runs** (`PeerMessageGroup.tsx`, issue #56): a run of consecutive
INTER-AGENT messages collapses to ONE quiet row, deliberately in the idiom of
the (pre-#374) collapsed tool run so the transcript gains no new visual vocabulary — same borderless
clickable-label treatment, same base-`button` resets (the app's global button
rule would otherwise make it read as a raised control), framed surface only when
`.av-open`. `.av-peer-run` (`.av-open`/`.av-closed`) > `.av-peer-run-header`
(button) > `.av-caret` + `.av-peer-run-label` (the verb summary — "Message from
alpha" / "3 messages from 2 agents", built by `describePeerRun`) +
`.av-peer-run-preview` (first line of a LONE message, dimmer than the label and
first to ellipse). Expanded body `.av-peer-run-body` > `.av-peer-msg` rows, each
with an `.av-peer-msg-from` mono microlabel (same treatment as
`.av-message-origin`) over `.av-peer-msg-text`. All colours route through
`--av-text-faint`/`--av-text-dim`/`--av-hairline*` — no raw hex.

Tool card (`ToolCard.tsx`): `.av-tool-card` + `.av-tool-<name-lowercased>` +
`.av-tool-errored`. Header `.av-tool-header-inner` > `.av-tool-icon` (SVG per
tool, `tool-icons.tsx`) + `.av-tool-name` + `.av-tool-summary`; status
`.av-tool-status` + `.av-tool-status-{ok,error,pending}` — with NO dot inside:
only `failed` in words for errors (+ `.av-tool-progress` "n/m" for TodoWrite,
`.av-sr-only` text for a11y). The `-pending` class is kept purely as the `:has()`
hook that accent-tints the running card's border and icon.
Bodies: `.av-tool-bash{,-desc,-cmd,-out,-prompt}`, `.av-tool-summary{-body,-line}`,
`.av-tool-detail{,-toggle}`, `.av-tool-generic{,-section,-label,-json}`,
`.av-tool-out-error`, `.av-tool-empty`. Todos `.av-tool-todos` > `.av-todo` +
`.av-todo-{completed,in_progress,pending}` > `.av-todo-mark` + `.av-todo-text`.
Task `.av-tool-task{,-meta,-agent,-desc,-prompt,-result}`.

Diff summary (`ToolDiff.tsx` — **one-line summary, no editor**): a single
`.av-diff.av-diff-summary` row > `.av-diff-path` + `.av-diff-kind` ("edit" or
"new file") + `.av-diff-counts` (`.av-diff-add` `+N` / `.av-diff-del` `−M`).
Code (`CodeBlock.tsx` — **Shiki**, static highlighted HTML): `.av-code-block` >
`.av-code-head` (`.av-code-lang` + `.av-code-copy`, `.av-code-copied` flash).
The Shiki theme follows `data-agent-theme` via `useAgentTheme` (`agent-theme.ts`).

Permission (`PermissionDialog.tsx`): `.av-permission-backdrop` (blurred) >
`.av-permission-dialog` (glass panel, app `.dialog` language; `max-height:
min(80vh,720px)` + flex column so it never overflows the viewport, body scrolls
as a safety net) > `.av-permission-header` (`.av-permission-eyebrow` with
`.av-permission-icon` chip + `.av-permission-queue`) /
`.av-permission-title` (`.av-permission-tool`) / `.av-permission-subtitle` /
`.av-permission-input` / `.av-permission-actions` / `.av-permission-deny{,-label}`
/ `.av-permission-reason`. **Deny is the safe first action; Allow is never
auto-focused and Escape denies** (component-enforced). This modal + backdrop
path is used ONLY for real tool permissions. **AskUserQuestion takes a separate,
non-modal path** — `PermissionDialog` returns the `AskUserQuestionCard` directly
(no backdrop, no scrim, background stays fully visible), since a question is not
a dangerous action.

AskUserQuestion (`AskUserQuestionCard.tsx`, Claude Code desktop style):
`.av-q{,-head,-pill,-heading,-icon-btn,-prompt,-options,-option,-option-active,
-option-main,-option-label,-option-desc,-option-key,-other-input,-actions,-next,
-kbd}`. **DOCKED above the composer** (rendered in the `PermissionSlot` position,
between the message list and `SessionControls`/`Composer`); `.av-q` uses
`margin:0 20px` + `--av-surface-raised` so it spans and blends with the composer
FIELD width. Header row: amber `1/N` progress pill (`--av-warn`) + question
heading + collapse-chevron and dismiss-✕ icon buttons. Options are full-width
numbered rows (bold label + gray desc + right-aligned `.av-q-option-key` badge);
**"Other" is the last numbered row** and reveals `.av-q-other-input`. Footer:
right-aligned Skip (ghost) + Next/Submit with an `.av-q-kbd` "Enter" hint chip.
**Keyboard: 1–9 select on the current page, Enter advances/submits, Escape
dismisses** — but the card YIELDS these keys when focus is in a text input
(composer, the Other field) via `isTypingTarget`, so typing a free-text turn
still works. **Multiple questions PAGE one at a time** (pill shows `page/N`,
Next advances, Submit on the last page); a **single** question shows `1/1` and
Next submits directly.

Inbox tray (`InboxTray.tsx`, issue #64): `.av-inbox{,-chip,-collapse,-glyph,
-head,-spacer,-list,-row,-from,-preview,-actions,-btn,-release,-refuse}`.
**AMBER (`--av-warn`)** via `color-mix`, matching the usage-limit and
MCP-pending chips — "needs your attention, nothing is broken", deliberately not
the error red, since a parked message is not a failure. Collapsed by default to
a single pill chip (mail that waited hours does not earn a list's vertical
space; the COUNT is the whole decision), expanding to an `--av-surface-sunken`
panel like `.av-queue`. Two deliberate departures from `.av-queue`: the row
actions stay **visible** rather than revealing on hover (they are the point of
the row, and a message the human has never seen must not hide its only
affordances), and `.av-inbox-preview` needs `min-width:0` or a long one-line
preview refuses to shrink and pushes the actions out of the row.

Buttons: `.av-btn` + `.av-btn-{primary,danger,ghost}` (permission/question actions
and the interrupt button share this family).

Deck bar (`SessionControls` in `StructuredView.tsx`): `.av-deck-bar` no longer
renders a row of its own — it is **`display:contents`**, a pure grouping wrapper
whose children are hoisted into `.av-composer-bar` (the composer card's bottom
row) as direct flex items. `SessionControls` is passed to `Composer` as its
`bar` prop rather than mounted as a sibling, so the whole send surface is one
frame. `.av-controls { display: contents }` dissolves `AgentControls` the same
way one level down, and `order` lays the result out left→right as **interrupt
(1) · menus (2) · remote control (3) · account badge (4) · send (9)**.

Two ordering invariants, both load-bearing (see the class contract above): the
send button needs an explicit high `order`, and it must be the ONLY item with
`margin-left:auto`. `.av-controls-menus` previously carried that auto margin and
lost it in the fold — two auto margins split the free space between them instead
of grouping the chips left.

`TurnFooter` is NO LONGER MOUNTED in this row. Its stats moved to `StripStats`
in the `.av-strip` readout under the card; `TurnFooter` itself is retained in
`TurnFooter.tsx` for the error state and shares the formatters. The interrupt
button is `display:none` while disabled — a permanently-dead Stop button is
noise in a row this dense, and Esc still interrupts from the composer.

Account badge (`.av-deck-account`, order 4 — last chip, separated from the
send-scoped menus by a `border-left` hairline so its bare label doesn't read as
loose text trailing the Remote-control chip): reuses the sidebar's
`WorkspaceAccountBadge` with `migratable`, so it shows which login the agent
runs as (the pin that drives the SDK session's `CLAUDE_CONFIG_DIR` in
`agent-sdk.ts buildSdkEnv`) and clicking it opens the same migrate menu. The
deck-bar rules re-scale the badge to this row's type/hover language and are
written at `.av-deck-account .account-badge.inline` specificity ON PURPOSE:
`styles.css` styles `.account-badge.inline` (+ `.usage`/`.err`/`.default`/
`.pending`) at 2–3 classes, so a 2-class selector here would TIE and be resolved
by stylesheet order. Colour is deliberately NOT overridden — the account's
identity tint is an inline `loginColor` style and the usage severity classes
carry the rest, both shared with the sidebar.

Its `.ws-account-popover` (portalled to `<body>`, `AccountBadge.tsx`) picks its
vertical side FROM MEASURED SPACE rather than always dropping down: it anchors
by `top` below the trigger when it fits, else by `bottom` above it. That matters
because the same component renders in the sidebar (room below) AND in this deck
bar, which sits at the BOTTOM of the window — anchored downward there, the menu
opened past the viewport and its options were unclickable. The flip test needs
the panel's real height, which is 0 on the first `useLayoutEffect` pass, so
`place()` re-runs on the next animation frame. `max-height`/`overflow-y` on the
popover cover the case where neither side fits (many accounts).

Controls (`AgentControls.tsx`): `.av-controls` > `.av-controls-interrupt`
(+`.av-controls-interrupt-dot`) + `.av-controls-menus` holding two `AvMenu`s
(model / permission mode — no field labels; tinted icons carry the meaning).

AvMenu (`AvMenu.tsx` — the view's dropdown primitive): borderless trigger
`.av-menu-trigger` (+`-open`, `-icon`, `-label`, `.av-menu-chevron`) opening a
PORTALLED `.av-menu-panel` (fixed, opens upward, dark glass in every theme —
it lives outside `.av-view`, so `--av-*` tokens do NOT resolve there; item
tints are literal hexes) > `.av-menu-item` (+`-active`, `-icon`, `-body`,
`-label`, `-desc`) + `.av-menu-check`. Keyboard: arrows/Enter/Escape, roving
highlight while focus stays on the trigger.

Composer skills autocomplete: `.av-ac` (absolute above `.av-composer-field`) >
`.av-ac-item` (+`-active`) > `.av-ac-name` + `.av-ac-desc` +
`.av-ac-source{,-project,-user}`; footer `.av-ac-hint` with kbd chips. The
composer input is MONO at code size (a command line, not a web form).

MCP manager popover (`McpPopover.tsx`, opened by SUBMITTING `/mcp`): `.av-mcp`
(absolute above `.av-composer-field`, same anchor + same fragility as `.av-ac` —
the field must keep `position:relative`, never `overflow:hidden`; unlike
`.av-ac`'s hardcoded dark glass it backs on `--av-surface-overlay`, so it
adapts to light for free) > `.av-mcp-title` (+`.av-mcp-loading`) >
`.av-mcp-row` (+`-off`) > `.av-mcp-dot{-ok,-bad,-pending,-off}` +
`.av-mcp-name` + `.av-mcp-meta` (auth-pending: `.av-mcp-authwait` +
`.av-mcp-spin` amber spinner) + `.av-mcp-reconnect` (↻ icon-button:
`opacity:0` at rest, revealed by `.av-mcp-row:hover` / `:focus-visible`;
`+-attn` variant always-visible + `--av-error`-tinted on failed/needs-auth
rows, where it runs the OAuth flow) + `.av-mcp-switch` (+`-on`,
`role="switch"`, disabled while an op is in flight) > `.av-mcp-knob`.
Disabled servers sit behind `.av-mcp-sep` + `.av-mcp-sect` (a button with
`aria-expanded`; `.av-mcp-sect-chev`/`-n`), collapsed by default.
`.av-mcp-empty` / `.av-mcp-error` / footer `.av-mcp-hint`. The popover itself
is `max-height`-capped with internal scroll (30+ server configs overflow the
viewport otherwise).

MCP health chip (`McpIndicator`): `.av-mcp-ind` (+`-failed`) > `.av-mcp-ind-dot`
(pulsing, `currentColor`, reduced-motion-safe). Amber `--av-warn` tint by
default, red `--av-error` on the `-failed` variant. NOTE: the composer bar
interleaves children via flex `order` (vim 0 · menus 2 · rc 3 · account 4 ·
interrupt 8 · send 9) — the chip carries `order:3` and relies on the DOM
tie-break to sit AFTER Remote control; a new bar chip without an explicit
order lands at the far LEFT (order 0), which is how this one shipped its
first drive.
MCP transcript notices reuse the interrupt marker's centered-divider treatment:
`.av-notice-mcp` (green `--av-add` dot) / `.av-notice-mcp-error` (red
`--av-error` dot) — hairline rules both sides, text carries the story, no label.
The Plafond mémoire notice (#322, D-Q7 B) is the one DEDICATED boxed notice row: `.av-notice-memory-cap` (`NoticeRow.tsx` `MemoryCapRow`) — label « Plafond mémoire », `.is-hard` (error tokens: a command was killed) / `.is-soft` (warn tokens: the warning level was crossed), the command in `.av-notice-chip` (the code-chip tokens), the time in `.av-notice-tag` at the right; the full plain sentence is its tooltip. Hooks: `data-notice="memory-cap"`, `data-memcap-tone`, `data-memcap-chip`. Contrast: the time keeps the row's full text colour (no opacity), and in the light theme the small labels go one step darker than the raw error/warn tokens (4.5:1). The chip cut is on CODE POINTS (`cutChars`, `memory-scope.ts`; also the 120-char tooltip sentence and `describeCommand`) so an emoji's surrogate pair is never split (a ZWJ sequence can still be cut); a blank command is no name (never an empty pill). Proof: SSR smoke `scripts/memory-cap-row-render-smoke.mjs` (`test:render` (dropped, #265)), 40 in-place mutants `scripts/memory-cap-row-mutants.mjs` (unit + SSR, not heavy; `--check` = dry anchor check, `--only` takes ids or `R<nn>` codes, an unknown one exits 2 — pinned by `mutant-dry-check-h2-322.test.ts`), pixels `pnpm run test:memory-cap-row-shot` (`scripts/memory-cap-row-screenshot.mjs`: the real pipeline record → `makeMemNotice` → `foldEvents` → `MessageBubble`, dark + light, wrapper `.av-view active` — a bare `.av-view` is `display:none`; own sway, heavy).

Turn footer (`TurnFooter.tsx`): `.av-turn-footer` (+`-running`/`-error`) >
`.av-turn-stat` (`.av-turn-stat-value` + `.av-turn-stat-label`). The **running**
variant is the real-time "working" readout: `.av-turn-spark` (rotating spark) +
`.av-turn-running-label` ("Working", shimmer) + `.av-turn-live-sep` + live
`.av-turn-live-time` / `.av-turn-live-tokens` (tabular-nums so ticking digits
don't reflow). Error `.av-turn-{error-icon,error-label,error-detail,error-spinner}`.
(`.av-turn-spinner` retained for the error-spinner; the running state uses the
spark, not the ring.)

## Bloc HTML frame (#415)

Structural classes in `agent-view-structure.css` (no theme layer of their own — the model's HTML is themed from inside the frame): `.av-bloc` (margin `0.8em 0`, `max-width: 860px`) wraps `.av-bloc-frame` (`display:block; width:100%; border:0; transparent`; height set inline from the frame's report). `.av-bloc-slot` wraps each bloc (the live-frame budget, #419: no styles of its own; `data-live`), and `.av-bloc.av-bloc-idle` > a div of the bloc's last height holds the layout while its frame is unmounted. `.av-bloc-pending` is the dashed placeholder (`--av-hairline-strong`, pulsing `--av-assistant` dot, the title). The frame receives `--av-text/-dim/-surface/-hairline-strong/-assistant/-add/-warn/-error` as `--bloc-fg/muted/surface/border/accent/ok/warn/err` and must not declare `color-scheme` (an opaque canvas). Frame title = the fence's `title` (accessible name). The app window has its normal network (D5, ADR 0011 amendment): a remote `<img>` in prose loads (rig `S1`); a bloc may fetch over `https:` only (rig `N1`/`N2`). The navigation confirmation (#416) reuses the permission glass (`.av-permission-backdrop` / `.av-permission-dialog`) and adds one class, `.av-bloc-nav-url` (mono, `overflow-wrap:anywhere`, selectable, scrolls past 40vh — the URL is never ellipsised).

**Chrome (#417, variant A — no frame, no title bar):** `.av-bloc` is `position:relative`. `.av-bloc-tools` (source `</>` ⇄ « Rendu », enlarge `⤢`; `.av-bloc-btn` = `--av-surface-raised` pill, `--av-text-dim`) sits at the bloc's top-right corner at `opacity:0; pointer-events:none` (a hidden action never steals a click meant for the bloc), revealed by `.av-bloc:hover`, `.av-bloc.is-hover` (the frame reports pointer in/out: the pointer over an iframe never gives the parent `:hover`), `:focus-within` (keyboard) or `.is-source` (then in flow above the code block, so its Copy button stays reachable). Taller than `BLOC_CLIP_PX` (420): `.av-bloc-clip.is-clipped` (`overflow:clip` — a focused control cannot scroll the clip box — height 420, `mask-image` fade over the last 90px — colour-independent) + `.av-bloc-more` (`.is-floating`: centred pill at the bottom edge « Afficher tout »; once expanded it is the in-flow « Réduire » so focus never lands on a vanished node). Source = the existing `CodeBlock` (`lang="html"`, shiki; plain mono above `BLOC_SOURCE_HIGHLIGHT_MAX` = 64 KiB — 250 KB highlighted ≈ 1.3 s of long tasks). Enlarge = `.av-bloc-overlay` (`position:absolute; inset:0; z-index:50`, `rgba(0,0,0,.6)`; stacking: composer popovers `.av-ac`/menus 30–40 < overlay 50 < `.av-permission-backdrop` 60 in `agent-view-theme.css`, so a pending permission stays reachable above it and no popover paints over it) portaled INTO the bloc's `.av-view` (its tokens apply there; a message row's `contain: layout` would trap a `fixed` overlay) around `.av-bloc-overlay-box` (`min(1100px,94%)` × 90%, `--av-surface`, head = title + « Fermer (Échap) », body scrolls the frame at its own height).

## Accessibility contract

- Every interactive element in `.av-view` gets a visible focus ring (`:focus-visible`
  box-shadow). Do not remove it.
- WCAG AA verified both themes on the real classes: body 15+:1, dim/tool-name
  ≥5.5:1, footer/faint metadata ≥4.7:1.
- All motion is inside `@media (prefers-reduced-motion: reduce)` guards.
- Components own the semantics (`aria-expanded` on collapsible headers,
  `role="dialog"`/`aria-modal` on the permission dialog, `role="status"` on the
  footer); the theme only styles.

## Inactive-pane hiding

An inactive `.av-view` is `display: none` (`agent-view-theme.css`), NOT just the
A2 layer's `visibility: hidden`. This originally guarded against Monaco's GPU
overlay layers painting over the terminal from a backgrounded tab; Monaco is
gone now, but `display: none` remains the cleanest way to keep an inactive pane
from contributing any paint/measure work while hidden.

## Perf / measurement safety

- Rows are measured by `offsetHeight` and carry `contain: layout style`. Keep
  vertical margin on `.av-message` / `.av-tool-card` (the measured content),
  NEVER on `.av-row`, so a row's height is a pure function of its content.
- Collapsible-body reveal + dialog entrance animate `opacity`/`transform` only.
- A5 runs a CDP performance trace on a long streaming session (hundreds of
  messages, injected via `window.__injectAgentEvent`) to confirm ~60fps —
  virtualization windowing, RAF delta batching, and per-bubble memoization are
  what hold it; the theme layer adds no per-frame cost.
