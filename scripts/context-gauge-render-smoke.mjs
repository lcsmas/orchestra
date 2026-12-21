// Render smoke-test for the context gauge (issue #15).
//
// WHY THIS EXISTS — it closes a coverage hole the unit suite structurally
// cannot see, found by the verifier: he re-added `if (!window) return null` to
// ContextGauge (reverting the exact behaviour the detached-session spec depends
// on) and all 844 unit tests still PASSED, because the behaviour lives in a
// React component that `node --test` never renders. He then had to build and
// drive the real app to catch it. A regression that only a full E2E can see
// will eventually ship, so the invariant is pinned here instead.
//
// `node --test --experimental-strip-types` strips types but does NOT transform
// JSX, so this bundles the REAL component with esbuild and renders it to static
// HTML — the assertions below are about actual output, not about a reducer that
// happens to hold the right numbers. Those are two different claims.
//
// Scoped to StripStats (the exported, actually-mounted wrapper) rather than the
// private ContextGauge: this tests the real mount path a user sees, and does not
// widen the module's API just to be testable.
//
// SELECTOR CONTRACT (composition with #16, the breakdown UI): every assertion
// below keys on a CLASS, `data-context-source`, or rendered TEXT — never on the
// element's TAG. #16 turns this node into a <button class=av-turn-context-btn>
// inside .av-ctx-anchor whenever the reading carries a breakdown, so a
// `div.av-turn-context` assertion would pass here and break legitimately there.
// Stable across both branches: `.av-turn-context`, `[data-context-source]`.
// NOR on POSITION: these assertions substring-match the rendered HTML and do no
// DOM walking (no nth-child, no direct-child paths, no parentElement), so extra
// nesting cannot break them — #16 wraps the node in <div class=av-ctx-anchor>,
// one level deeper.
// Verified by simulation, not assumed: patching the component to render #16's
// exact structure — a <button class=av-turn-context-btn aria-label=...> inside
// <div class=av-ctx-anchor> — leaves this harness ALL PASS, unchanged.
//
// Run: node scripts/context-gauge-render-smoke.mjs

import { createRequire } from 'node:module';
const require_ = createRequire(import.meta.url);
// Resolve the esbuild vite already ships rather than adding a dependency just
// for this harness. pnpm's layout means it may live under node_modules/vite OR
// only in the .pnpm store, so try both before giving up.
function loadEsbuild() {
  const roots = [
    process.cwd() + '/node_modules/vite',
    process.cwd() + '/node_modules',
    process.cwd(),
  ];
  for (const paths of roots) {
    try {
      return require_(require_.resolve('esbuild', { paths: [paths] }));
    } catch {
      /* try the next root */
    }
  }
  const store = require_('node:fs')
    .globSync?.(process.cwd() + '/node_modules/.pnpm/esbuild@*/node_modules/esbuild') ?? [];
  if (store.length) return require_(store[0]);
  throw new Error('esbuild not resolvable — run `pnpm install` first');
}
const { build } = process.env.ORCHESTRA_ESBUILD
  ? require_(process.env.ORCHESTRA_ESBUILD)
  : loadEsbuild();
import { renderToString } from 'react-dom/server';
import React from 'react';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outfile = path.join(repoRoot, 'node_modules', '.cache', 'context-gauge-render-smoke.mjs');
const entry = `
import { StripStats } from ${JSON.stringify(path.join(repoRoot, 'src/renderer/components/agent/TurnFooter.tsx'))};
// The panel BODY, exported so its interior can be rendered without a click:
// the popover is closed in the initial DOM by design, so a StripStats render
// can never reach the detail lists (issue #31's render assertion failed this
// way first). ContextBreakdownBody was written standalone-renderable for
// exactly this.
import { ContextBreakdownBody } from ${JSON.stringify(path.join(repoRoot, 'src/renderer/components/agent/ContextBreakdownPanel.tsx'))};
import { buildContextBreakdown } from ${JSON.stringify(path.join(repoRoot, 'src/shared/context-breakdown.ts'))};
// #26 item 1: the tool card's STRUCTURAL denied/interrupted/cancelled state.
// Rendered here for the same reason the gauge is: the classification lives in a
// React component, so the unit suite can prove the normalizer emits the kind
// but never that the card SHOWS it.
import { ToolCard } from ${JSON.stringify(path.join(repoRoot, 'src/renderer/components/agent/ToolCard.tsx'))};
export { StripStats, ContextBreakdownBody, buildContextBreakdown, ToolCard };
`;
const entryFile = path.join(repoRoot, 'node_modules', '.cache', 'context-gauge-entry.tsx');
fs.mkdirSync(path.dirname(entryFile), { recursive: true });
fs.writeFileSync(entryFile, entry);

await build({
  entryPoints: [entryFile],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  loader: { '.css': 'empty' },
  logLevel: 'silent',
});

const noop = () => () => {};
const bridge = new Proxy(
  {},
  {
    get: (_t, prop) =>
      typeof prop === 'string' && prop.startsWith('on') ? noop : async () => undefined,
  },
);
globalThis.self = globalThis;
globalThis.window = { orchestra: bridge, addEventListener: () => {}, removeEventListener: () => {} };
globalThis.document = { addEventListener: () => {}, removeEventListener: () => {} };
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const { StripStats, ContextBreakdownBody, buildContextBreakdown, ToolCard } = await import(`${outfile}?t=${Date.now()}`);

// #47: real captured payloads + validating builders. Imported rather than
// hand-written — see scripts/fixtures/README.md for why.
import {
  liveContextUsage,
  contextCommandUsage,
  toolResultMetaTrio,
} from './fixtures/index.mjs';
import { normalizeSdkMessage } from '../src/shared/agent-events.ts';

let failures = 0;
const check = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

// ── #41: CLASS-LIST MEMBERSHIP, NOT SUBSTRING ───────────────────────────────
// `html.includes('av-turn-context')` is SUBSTRING-SHADOWED: the sibling class
// `av-turn-context-ok` on the very same element satisfies it, so renaming the
// stable `.av-turn-context` hook while leaving the -level class intact passed
// every gate (measured on the unfixed harness: RC=0, 45 ok, 0 FAIL — identical
// to baseline). The selector contract in this file's header advertises
// `.av-turn-context` as stable, so it must be enforced as a real CLASS.
//
// Parse each class attribute and test membership of the whitespace-separated
// token list — the same rule a CSS selector and DOMTokenList apply. Prefix
// classes (`av-turn-context-ok`, `-btn`, `-bar`, `-fill`) are DIFFERENT tokens
// and no longer count as this one.
const classAttrRe = /\sclass="([^"]*)"/g;
/** Every distinct class token present anywhere in the rendered HTML. */
function classTokens(html) {
  const out = new Set();
  for (const m of html.matchAll(classAttrRe)) {
    for (const tok of m[1].split(/\s+/)) if (tok) out.add(tok);
  }
  return out;
}
/** True when `cls` appears as a WHOLE class token, not as a substring. */
const hasClass = (html, cls) => classTokens(html).has(cls);

/** A folded session carrying only what the gauge reads. */
const session = (contextUsage, lastTurn) => ({
  contextUsage,
  lastTurn,
  totalCostUsd: 0,
  messages: [],
  pendingPermissions: [],
});
const render = (s) => renderToString(React.createElement(StripStats, { session: s }));

// ── THE INVARIANT THE VERIFIER'S MUTATION BROKE ─────────────────────────────
// A transcript reading has maxTokens === null BY DESIGN (the transcript records
// no window — measured absent on all 1,543 real assistant lines). The gauge
// must render the TRUE TOKEN COUNT there, never nothing. Re-adding a
// window-required early return makes this the ONLY failing assertion.
console.log('detached/history session (window unknown):');
{
  const html = render(
    session({ totalTokens: 502955, maxTokens: null, percentage: null, source: 'transcript', at: 1 }),
  );
  check('gauge RENDERS with no window (the detached-session bug)', hasClass(html, 'av-turn-context'),
    'a windowless reading must not vanish — this is what the E2E caught');
  check('shows the true token count', html.includes('503k'));
  check('shows NO fabricated percentage', !html.includes('%<') && !/>\d+%</.test(html));
  check('provenance is readable', html.includes('data-context-source="transcript"'));
}

console.log('live session (window known):');
{
  const html = render(
    session({ totalTokens: 73191, maxTokens: 200000, percentage: 37, source: 'live', at: 1 }),
  );
  check('renders the percentage', html.includes('37%'));
  check('provenance says live', html.includes('data-context-source="live"'));
  check('quiet at 37% (not amber/red)', hasClass(html, 'av-turn-context-ok'));
}

console.log('a [1m] transcript reading still gets a real percentage:');
{
  const html = render(
    session({ totalTokens: 502955, maxTokens: 1000000, percentage: 50, source: 'transcript', at: 1 }),
  );
  check('renders 50%, not a token count', html.includes('50%'));
}

console.log('threshold styling:');
{
  const at = (pct) =>
    render(session({ totalTokens: pct * 2000, maxTokens: 200000, percentage: pct, source: 'live', at: 1 }));
  check('amber at 75%', hasClass(at(75), 'av-turn-context-low'));
  check('red at 90%', hasClass(at(90), 'av-turn-context-critical'));
  // An over-limit session must READ past 100% while the BAR stays clamped.
  const over = render(
    session({ totalTokens: 220000, maxTokens: 200000, percentage: 110, source: 'live', at: 1 }),
  );
  check('over-limit reads 110%, not pinned to 100', over.includes('110%'));
  check('but the meter is clamped to its 12 segments', (over.match(/data-on="1"/g) ?? []).length === 12);
}

console.log('turn-end fallback (no emitted reading):');
{
  const html = render(session(undefined, {
    type: 'turn-end', isError: false, numTurns: 1, costUsd: 0.01, durationMs: 10,
    usage: null, contextUsedTokens: 50000, contextWindow: 200000,
  }));
  check('renders from turn-end fields', html.includes('25%'));
  check('and is TAGGED turn-end, not live', html.includes('data-context-source="turn-end"'),
    'a fabricated turn-end must be distinguishable from a real live reading');
}

// ── #16: the breakdown panel's SHOW/HIDE, rendered ──────────────────────────
// Same coverage argument as everything above, one level up: `expandable` is
// decided in describeContextGauge (pure, unit-tested), but whether the gauge
// becomes a BUTTON with a panel is a fact about the rendered DOM, and the unit
// suite cannot see it. Note every fixture above carries NO categories, so all of
// them exercise the plain-div path only — without these two cases the button
// path had zero render coverage and a regression there would have been silent.
console.log('#16 breakdown panel:');
{
  const withBreakdown = {
    totalTokens: 73191, maxTokens: 200000, percentage: 37, source: 'live', at: 1,
    categories: [
      { name: 'Memory files', tokens: 52060, kind: 'used' },
      { name: 'System tools', tokens: 14144, kind: 'used' },
      { name: 'MCP tools (deferred)', tokens: 52191, kind: 'deferred' },
      { name: 'Free space', tokens: 126809, kind: 'free' },
    ],
    memoryFiles: [{ path: '/home/u/proj/CLAUDE.md', type: 'Project', tokens: 50815 }],
    mcpTools: [{ name: 'mcp__github__create_issue', serverName: 'github', tokens: 890 }],
  };
  const html = render(session(withBreakdown));
  check('a reading WITH categories renders a button', hasClass(html, 'av-turn-context-btn'));
  check('the button is wrapped in the popover anchor', hasClass(html, 'av-ctx-anchor'));
  check('it advertises the dialog', html.includes('aria-haspopup="dialog"'));
  check('closed by default — no panel in the initial DOM', !hasClass(html, 'av-ctx-panel'));
  check('provenance still readable on the button', html.includes('data-context-source="live"'));
  check('the gauge still reads 37%', html.includes('37%'));

  // The degradation half. A transcript reading can look "complete" (it carries a
  // window and a percentage on the [1m] path) yet has no breakdown — it must
  // stay a plain div, or every history pane offers a click that opens nothing.
  const noBreakdown = render(
    session({ totalTokens: 502955, maxTokens: 1000000, percentage: 50, source: 'transcript', at: 1 }),
  );
  check('a reading WITHOUT a breakdown stays a plain div', !hasClass(noBreakdown, 'av-turn-context-btn'));
  check('...and offers no popover anchor', !hasClass(noBreakdown, 'av-ctx-anchor'));
  check('...but still renders the gauge', hasClass(noBreakdown, 'av-turn-context'));

  // #31: a plugin-sourced skill must render its PLUGIN as the meta, not the
  // bare source 'plugin'. Rendered via ContextBreakdownBody rather than
  // StripStats: the popover is CLOSED in the initial DOM, so a StripStats
  // render structurally cannot reach the skills list — my first version of
  // this assertion failed for exactly that reason, against correct code.
  // This is also the FIRST render coverage of the detail-list markup
  // (.av-ctx-section / .av-ctx-list), which no harness had ever exercised.
  {
    const usage = {
      totalTokens: 5000, maxTokens: 200000, percentage: 3, source: 'live', at: 1,
      categories: [{ name: 'Skills', tokens: 28, kind: 'used' }],
      skills: [
        { name: 'channel-digest', source: 'plugin', pluginName: 'slack', tokens: 22 },
        { name: 'retro', source: 'userSettings', tokens: 6 },
      ],
      memoryFiles: [{ path: '/home/u/proj/CLAUDE.md', type: 'Project', tokens: 50815 }],
      mcpTools: [
        { name: 'mcp__github__a', serverName: 'github', tokens: 10 },
        { name: 'mcp__github__b', serverName: 'github', tokens: 20 },
      ],
    };
    const breakdown = buildContextBreakdown(usage);
    const html = renderToString(
      React.createElement(ContextBreakdownBody, { usage, breakdown }),
    );
    check('#31 plugin skill renders its plugin name', html.includes('slack'));
    check('#31 non-plugin skill still renders its source', html.includes('userSettings'));
    check('detail sections render at all (first coverage)', hasClass(html, 'av-ctx-section'));
    check('memory file path is shortened', html.includes('CLAUDE.md'));
    check('mcp tools group by server', html.includes('github') && html.includes('2 tools'));
  }

  // The null-window arm INSIDE the button. `label` is computed in the pure layer
  // ('503k' when there is no percentage), and the aria-label interpolates it —
  // so a live reading that carries a breakdown but no window must announce the
  // token count, never a fabricated percentage. Every other button fixture has a
  // window, so without this case that arm is unexercised.
  const noWindowExpandable = render(session({
    totalTokens: 502955, maxTokens: null, percentage: null, source: 'live', at: 1,
    categories: [{ name: 'Memory files', tokens: 52060, kind: 'used' }],
  }));
  check('windowless + breakdown still renders a button', hasClass(noWindowExpandable, 'av-turn-context-btn'));
  check('...and its aria-label reads the token count', noWindowExpandable.includes('Context 503k used'));
  // Scoped to the READOUT, not the raw HTML: the bar legitimately carries
  // `width:0%` (a clamped fill for an unknown window), so a bare /\d+%/ over the
  // markup fails against correct code — my first version of this assertion did
  // exactly that. Assert on the displayed value and the aria-label instead.
  check('...with no fabricated percentage in the readout',
    !/>\s*\d+%\s*</.test(noWindowExpandable) && !/aria-label="[^"]*\d+%/.test(noWindowExpandable));

  // Content-gated, not source-gated: a LIVE reading whose categories all came
  // back zero has nothing to show and must degrade identically.
  const zeroCats = render(session({
    totalTokens: 100, maxTokens: 200000, percentage: 0, source: 'live', at: 1,
    categories: [{ name: 'Messages', tokens: 0, kind: 'used' }],
  }));
  check('a LIVE reading with only zero-token categories degrades too', !hasClass(zeroCats, 'av-turn-context-btn'),
    'this is the case a source-gate would wrongly let through into an empty panel');
}

console.log('nothing to show:');
{
  check('no reading and no turn -> renders nothing', render(session(undefined, undefined)) === '');
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
// ─── #26 item 1: tool card renders the structural classification ────────────
// SELECTOR CONTRACT: assertions key on rendered TEXT and on `data-nonexec`,
// never on tags or positions, so restyling cannot silently break them.
console.log('tool card classification (#26):');
const toolMsg = (toolResult) => ({
  id: 'tc1',
  role: 'tool',
  at: 0,
  toolUse: { toolUseId: 'tc1', name: 'Bash', inputJson: '{}', input: { command: 'rm -rf /' } },
  toolResult,
  done: true,
});
const renderTool = (toolResult) =>
  renderToString(React.createElement(ToolCard, { message: toolMsg(toolResult) }));

{
  // A denial classified from the sidecar reads "denied", NOT "failed".
  const html = renderTool({
    content: 'The operation could not be completed.',
    isError: true,
    nonExecutionKind: 'user-rejected',
    userFeedback: 'use the other path',
  });
  check('a denied tool call renders "denied"', html.includes('denied'), html.slice(0, 200));
  check('...and is not mislabelled "failed"', !html.includes('failed'));
  check('...carrying the kind on data-nonexec', html.includes('data-nonexec="user-rejected"'));
  check('...and quotes the human deny comment', html.includes('use the other path'));
}
{
  const html = renderTool({ content: 'x', isError: true, nonExecutionKind: 'interrupted' });
  check('an interrupted tool call renders "interrupted"', html.includes('interrupted'));
  check('...and is not mislabelled "failed"', !html.includes('failed'));
}
{
  const html = renderTool({ content: 'x', isError: true, nonExecutionKind: 'cancelled' });
  check('a cancelled tool call renders "cancelled"', html.includes('cancelled'));
}
{
  // FALSIFIABILITY: the same errored card WITHOUT a sidecar must still read
  // "failed" — this is the arm that fails if classification were faked from
  // prose or defaulted on.
  const html = renderTool({
    content: 'The user doesn\u2019t want to proceed with this tool use.',
    isError: true,
    nonExecutionKind: null,
    userFeedback: null,
  });
  check('an unclassified error still reads "failed"', html.includes('failed'));
  check('...and carries no data-nonexec', !html.includes('data-nonexec'));
  check('...and shows no deny-comment block', !html.includes('av-tool-deny-feedback'));
}
{
  // A SUCCESSFUL call is never given an error/classification state.
  const html = renderTool({ content: 'ok', isError: false, nonExecutionKind: null });
  check('a successful tool call renders no failure word', !html.includes('failed'));
  check('...and no data-nonexec', !html.includes('data-nonexec'));
}

// ── #47: THE REAL CAPTURED PAYLOADS, RENDERED ───────────────────────────────
// Every assertion above this line renders a payload that was HAND-WRITTEN in
// this file — which is exactly the class of rig the fixture library exists to
// retire (10/10 apparent defects across two fleets were rig-side). These last
// checks render the REAL captures instead, so the harness proves the component
// against what the runtime actually sends, not against our idea of it.
console.log('real captured payloads (scripts/fixtures):');
{
  // Both builders VALIDATE on construction — a malformed capture throws here,
  // as a loud harness failure, rather than becoming a phantom component defect.
  const live = liveContextUsage();
  const html = render(session(live));
  check('the REAL getContextUsage() capture renders a gauge', hasClass(html, 'av-turn-context'));
  check('...at the captured 37%', html.includes('37%'));
  check('...tagged live', html.includes('data-context-source="live"'));
  check('...and is expandable (it carries a breakdown)', hasClass(html, 'av-turn-context-btn'));

  // The nested skills.skillFrontmatter[] arm, rendered end-to-end: this is the
  // shape a flat-array assumption silently drops.
  const bodyHtml = renderToString(
    React.createElement(ContextBreakdownBody, { usage: live, breakdown: buildContextBreakdown(live) }),
  );
  check('...its NESTED skills reach the panel', bodyHtml.includes('slack'));
  check('...and its deferred rows are labelled', /deferred/i.test(bodyHtml));

  // The other wire shape, from its own real capture.
  const cmd = contextCommandUsage();
  const cmdHtml = render(session(cmd));
  check('the REAL /context capture renders too', hasClass(cmdHtml, 'av-turn-context'));
  check('...at the captured 34%', cmdHtml.includes('34%'));
  check('...tagged context-command', cmdHtml.includes('data-context-source="context-command"'));
}
{
  // The tool_result_meta trio, normalized from the real sidecar captures and
  // rendered through the actual card — replacing three hand-built literals.
  const trio = toolResultMetaTrio();
  for (const [name, expected] of [
    ['denied', 'denied'],
    ['interrupted', 'interrupted'],
    ['cancelled', 'cancelled'],
  ]) {
    const evs = normalizeSdkMessage(trio[name], { seq: 0, now: () => 1 });
    const ev = evs.find((e) => e.type === 'tool-result');
    const html = renderTool({
      content: ev.content,
      isError: ev.isError,
      nonExecutionKind: ev.nonExecutionKind,
      userFeedback: ev.userFeedback,
    });
    check(`the REAL '${name}' sidecar capture renders "${expected}"`, html.includes(expected));
  }
}

// ── #35: SOURCE-BOUND ASSERTIONS FOR THE HORIZONTAL VIEWPORT CLAMP ───────────
//
// WHAT THIS CANNOT DO: it CANNOT see geometry. `renderToString` has no layout
// engine — every rect here would be 0x0 — so nothing in this file can prove the
// panel actually stays inside the viewport. That was measured over CDP against
// the built app (issue #35: at the enforced 900px minWidth with the sidebar
// dragged to its max 560, the panel's right edge sat at 1097.63 vs vw=900,
// i.e. 197.63px off-screen; fixed it lands at 894.4). Those numbers are NOT
// re-derived here and this file must never be read as re-verifying them.
//
// WHAT IT DOES: fails loudly if the clamp is DELETED. The clamp is one small
// `useLayoutEffect` plus one CSS declaration, exactly the shape a future
// "simplify" pass removes as dead weight — and with no CI-runnable geometry
// gate in this repo, nothing else would notice. So assert the mechanism
// survived into the COMPILED bundle that the renders above executed (not a
// re-read of the .tsx text, so a clamp that fails to compile is caught too),
// and that the CSS half is still in the stylesheet.
console.log('\nContext panel horizontal clamp (#35) — source-bound, NOT geometry:');
{
  const bundle = fs.readFileSync(outfile, 'utf8');

  // POSITIVE CONTROLS FIRST — an unreadable path or an empty file would make
  // every assertion below pass vacuously in the "absent" direction.
  check(
    'CONTROL: the bundle is readable and contains the panel code',
    bundle.length > 10_000 && bundle.includes('av-ctx-panel'),
    `bundle length ${bundle.length}`,
  );
  check(
    'CONTROL: a pattern that must NOT exist is absent',
    !bundle.includes('zzzNoSuchPatternZzz'),
  );

  // Patterns are matched against esbuild's ACTUAL emitted text, read out of
  // this very bundle while writing them rather than guessed. Both a readable
  // and a minified spelling are accepted so a config change does not false-fail.
  check(
    'the clamp custom property survives compilation',
    /--av-ctx-shift/.test(bundle),
    'no `--av-ctx-shift` in the bundle — the horizontal clamp was removed',
  );
  check(
    'the clamp measures the panel rect against the viewport',
    /getBoundingClientRect\(\)/.test(bundle) && /innerWidth:\s*window\.innerWidth/.test(bundle),
    'the overhang measurement is gone, or the viewport width is no longer passed to the clamp',
  );
  // The var must be CLEARED before measuring, or a previous shift is baked into
  // the reading and successive corrections compound toward zero.
  check(
    'the clamp clears its own shift before measuring',
    /removeProperty\(\s*["'`]--av-ctx-shift["'`]\s*\)/.test(bundle),
    'the reset-before-measure step is gone — shifts would compound on resize',
  );
  // The left-edge guard: shifting by the raw overhang would push the panel off
  // the LEFT edge when the anchor sits far left (measured: left=-248.16px).
  // NB the shape below matches `computeCtxShift` in `shared/context-breakdown.ts`,
  // NOT inline arithmetic in the .tsx. The math was extracted there so the unit
  // suite can execute it (see that file's comment); this assertion followed it.
  // It false-FAILED loudly during that refactor rather than silently passing,
  // which is the intended failure direction for a structural gate.
  check(
    'the left-edge clamp survives compilation',
    /Math\.min\(\s*overhang\s*,\s*Math\.max\(\s*0\s*,\s*left\s*\)\s*\)/.test(bundle),
    'the left-edge clamp is gone — the fix would become its own mirror bug',
  );
  check(
    'the panel delegates the shift math to the shared pure function',
    /computeCtxShift\s*\(/.test(bundle),
    'the panel no longer calls computeCtxShift — the math may have been re-inlined into the .tsx, where no unit test can reach it',
  );

  // The CSS half. The JS above only sets a custom property; without this
  // declaration it is inert, and that failure is invisible to every render
  // assertion in this file.
  const css = fs.readFileSync(path.join(repoRoot, 'src/renderer/agent-view-theme.css'), 'utf8');
  check(
    'CONTROL: the stylesheet is readable and contains the panel rule',
    css.length > 10_000 && css.includes('.av-ctx-panel'),
    `css length ${css.length}`,
  );
  // SCOPE TO THE RULE BODY, NOT THE WHOLE FILE. Measured while building this:
  // a whole-file `/max-height:\s*60vh/` test stayed GREEN after the declaration
  // was deleted from `.av-ctx-panel`, because the stylesheet carries a second
  // `max-height:60vh` (and seven `overflow-y:auto`) in unrelated rules. A probe
  // aimed at the wrong subject cannot fail — it was a vacuous assertion until
  // the mutant matrix caught it.
  const panelRule = (() => {
    const at = css.indexOf('.av-ctx-panel {');
    if (at < 0) return '';
    const close = css.indexOf('}', at);
    return close < 0 ? '' : css.slice(at, close);
  })();
  check(
    'CONTROL: the `.av-ctx-panel` rule body was isolated',
    panelRule.length > 100 && panelRule.includes('width: 320px'),
    `panel rule length ${panelRule.length}`,
  );
  check(
    'the panel rule consumes the shift via translateX',
    /transform:\s*translateX\(\s*calc\([^)]*--av-ctx-shift/.test(panelRule),
    'the `translateX(calc(... --av-ctx-shift ...))` declaration is gone — the JS is inert',
  );
  // The vertical clamp is a documented contract item (agent-view-design.md);
  // the horizontal one was ADDED ALONGSIDE it, never replacing it.
  check(
    'the vertical clamp contract (max-height:60vh + scroll) is still intact',
    /max-height:\s*60vh/.test(panelRule) && /overflow-y:\s*auto/.test(panelRule),
    'the #16 vertical contract was dropped while adding the horizontal clamp',
  );
}

// ── #33: DIALOG A11Y — FOCUS MANAGEMENT + CONTRAST, source-bound ─────────────
//
// SAME LIMITATION AS #35 ABOVE: renderToString has no layout engine and does no
// focus dispatch, so this file CANNOT prove focus actually moves or that a Tab
// is trapped — that is what the CDP driver / screenshot rig do. What it DOES:
// fail loudly if the focus-management or contrast fix is DELETED, since these are
// small effects/one CSS token exactly the shape a "simplify" pass strips, and
// nothing else in the fast suite would notice. Each assertion below FAILED on the
// pre-fix bundle (red-pre) and passes now (green-post) — recorded in the #33
// close-out. Patterns matched against esbuild's ACTUAL emitted text.
console.log('\nContext panel dialog a11y (#33) — source-bound, NOT behaviour:');
{
  const bundle = fs.readFileSync(outfile, 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'src/renderer/agent-view-theme.css'), 'utf8');

  // CONTROL: the panel code is present, and a must-not pattern is absent.
  check(
    'CONTROL: bundle carries the panel dialog',
    bundle.includes('av-ctx-panel') && bundle.includes('Context breakdown'),
    `bundle length ${bundle.length}`,
  );

  // (1) FOCUS ON OPEN: the panel is programmatically focusable and grabs focus.
  // Pre-fix the dialog had no tabIndex and never called focus(): a keyboard/AT
  // user opened a role=dialog and stayed stranded on the trigger.
  check(
    'the dialog is programmatically focusable (tabIndex -1)',
    /tabIndex:\s*-1/.test(bundle),
    'no tabIndex=-1 on the panel — a role=dialog that cannot receive focus',
  );
  check(
    'the dialog focuses itself on open',
    /current\??\.focus\(\)/.test(bundle) || /ref\.current[^\n]*focus\(\)/.test(bundle),
    'the focus-on-open call is gone — the dialog opens without moving focus into it',
  );
  // (2) FOCUS RESTORE: capture the opener and restore on unmount (=close).
  check(
    'the opener is captured for focus restore',
    /document\.activeElement/.test(bundle),
    'the opener capture is gone — focus is not returned to the trigger on close',
  );
  check(
    'restore is guarded against a detached opener',
    /isConnected/.test(bundle),
    'the isConnected guard is gone — restoring focus to an unmounted node',
  );
  // (3) FOCUS TRAP: Tab is intercepted while the dialog is open.
  check(
    'Tab is trapped inside the dialog',
    /["'`]Tab["'`]/.test(bundle) && /preventDefault\(\)/.test(bundle),
    'the Tab trap is gone — focus can fall through to the composer behind the dialog',
  );
  // (4) aria-modal announces the dialog as modal to AT.
  check(
    'the dialog advertises aria-modal',
    /aria-modal/.test(bundle),
    'aria-modal is gone — AT will not treat the breakdown as a modal dialog',
  );

  // (5) CONTRAST: the count badge no longer uses --av-text-faint (measured
  // 3.34:1 dark / 4.11:1 light on the tinted pill — below WCAG AA 4.5:1). Scope
  // to the RULE BODY (a whole-file test is vacuous — many rules use text-faint).
  const countRule = (() => {
    const at = css.indexOf('.av-ctx-section-count {');
    if (at < 0) return '';
    const close = css.indexOf('}', at);
    // Strip CSS comments so a token NAMED in a comment (e.g. "not
    // --av-text-faint") cannot satisfy or defeat a declaration-level check.
    return close < 0 ? '' : css.slice(at, close).replace(/\/\*[\s\S]*?\*\//g, '');
  })();
  check(
    'CONTROL: the `.av-ctx-section-count` rule body was isolated',
    countRule.length > 40 && countRule.includes('border-radius: 999px'),
    `count rule length ${countRule.length}`,
  );
  // Match the COLOR declaration specifically, not any mention of the token.
  const countColor = (countRule.match(/color:\s*var\((--av-[\w-]+)\)/) || [])[1] || '';
  check(
    'the count badge uses --av-text-dim (AA), not --av-text-faint (sub-AA)',
    countColor === '--av-text-dim',
    `count-badge color is var(${countColor || '?'}) — the sub-AA --av-text-faint would fail 4.5:1`,
  );
  // (6) The focus ring for the focused dialog exists in the stylesheet.
  check(
    'a visible focus ring is defined for the focused dialog',
    /\.av-ctx-panel:focus-visible/.test(css) && /--av-focus-ring/.test(css),
    'the dialog focus ring is gone — keyboard focus lands invisibly',
  );
}

process.exit(failures === 0 ? 0 : 1);
