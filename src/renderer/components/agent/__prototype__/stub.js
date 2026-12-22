// PROTOTYPE — browser stub of the preload API so the renderer runs in plain Chrome.
const deep = () => { const kids = new Map(); return new Proxy([], { get(t, k) { if (k === 'then' || k === 'toJSON') return undefined; if (typeof k === 'symbol' || k in t) return t[k]; if (typeof String.prototype[k] === 'function') return (...a) => String.prototype[k].apply('', a); if (!kids.has(k)) kids.set(k, deep()); return kids.get(k); } }); };
const api = new Map();
window.orchestra = new Proxy({}, { get: (_, k) => { if (!api.has(k)) { const v = deep(); api.set(k, String(k).startsWith('on') ? () => () => {} : async () => v); } return api.get(k); } });
const ws = (id, branch, status) => ({ id, name: branch, repoPath: '/demo/metarepo', worktreePath: '/demo/wt/' + id, branch, baseBranch: 'master', createdAt: Date.now(), lastTurnStartAt: Date.now(), status, agent: 'claude', accountId: 'acc', model: 'claude-opus-5-6', sdkEffort: 'medium' });
const WSS = [ws('ws-gauge', 'gauge-tokens-after-restart', 'idle'), ws('ws-idle', 'fix-swap-label', 'idle')];
// The real Opus 5.6 turn (display: summarized), captured 2026-12-22. `live` replays it at its real pace.
const PROMPT = "La jauge de contexte affiche parfois un nombre de tokens au lieu d'un pourcentage après un redémarrage. Trouve pourquoi, vérifie, puis dis-moi la cause et le correctif le plus sûr.";
let seq = 1, runs = 0, timers = [];
const ev = (e) => window.__injectAgentEvent('ws-gauge', { seq: seq++, at: Date.now(), ...e });
const end = () => ev({ type: 'turn-end', sessionId: 'proto', costUsd: 0.31, numTurns: 9, durationMs: 47500, contextUsedTokens: 68000, contextWindow: 1000000, usage: { inputTokens: 12000, outputTokens: 4200, cacheCreationInputTokens: 900, cacheReadInputTokens: 51000 } });
window.__rsPlay = (live) => {
  timers.forEach(clearTimeout); timers = [];
  const run = ++runs; const tag = (e) => (e.toolUseId ? { ...e, toolUseId: e.toolUseId + '-' + run } : e);
  if (run > 1) end();
  ev({ type: 'user-message', text: PROMPT });
  if (!live) { for (const { e } of window.__TURN) ev(tag(e)); end(); return; }
  for (const { t, e } of window.__TURN) timers.push(setTimeout(() => ev(tag(e)), t));
  timers.push(setTimeout(end, window.__TURN.at(-1).t + 100));
};
const seed = () => {
  if (!window.__orchestraSetState || !window.__injectAgentEvent) return setTimeout(seed, 100);
  setTimeout(() => {
    window.__orchestraSetState({ repos: [{ path: '/demo/metarepo', name: 'orchestra', defaultBranch: 'master', accountId: 'acc' }], accounts: [{ id: 'acc', label: 'mc', configDir: '/demo/cfg' }], workspaces: WSS, activeId: 'ws-gauge', view: 'structured' });
    window.__rsPlay(false);
  }, 1200);
};
seed();
