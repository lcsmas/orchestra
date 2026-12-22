// PROTOTYPE — browser stub of the preload API so the renderer runs in plain Chrome.
const deep = () => { const kids = new Map(); return new Proxy([], { get(t, k) { if (k === 'then' || k === 'toJSON') return undefined; if (typeof k === 'symbol' || k in t) return t[k]; if (typeof String.prototype[k] === 'function') return (...a) => String.prototype[k].apply('', a); if (!kids.has(k)) kids.set(k, deep()); return kids.get(k); } }); };
const api = new Map();
window.orchestra = new Proxy({}, { get: (_, k) => { if (!api.has(k)) { const v = deep(); api.set(k, String(k).startsWith('on') ? () => () => {} : async () => v); } return api.get(k); } });
const ws = (id, branch, status) => ({ id, name: branch, repoPath: '/demo/metarepo', worktreePath: '/demo/wt/' + id, branch, baseBranch: 'master', createdAt: Date.now(), lastTurnStartAt: Date.now(), status, agent: 'claude', accountId: 'acc', model: 'claude-opus-5-6', sdkEffort: 'medium' });
const WSS = [ws('ws-helptech', 'helptech-watch-unresolved-spawn', 'idle'), ws('ws-deploy', 'follow-staging-deploy', 'idle'), ws('ws-run', 'fix-swap-imei-switch', 'running'), ws('ws-idle', 'find-helptech-loop-skill', 'idle')];
const seed = () => {
  if (!window.__orchestraSetState || !window.__injectAgentEvent) return setTimeout(seed, 100);
  setTimeout(() => {
    window.__orchestraSetState({ repos: [{ path: '/demo/metarepo', name: 'metarepo', defaultBranch: 'master', accountId: 'acc' }], accounts: [{ id: 'acc', label: 'mc', configDir: '/demo/cfg' }], workspaces: WSS, activeId: 'ws-helptech', view: 'structured' });
    for (const w of WSS) {
      let seq = 1; const ev = (e) => window.__injectAgentEvent(w.id, { seq: seq++, at: Date.now(), ...e });
      const say = (t) => { ev({ type: 'block-start', index: 0, kind: 'text' }); ev({ type: 'text-delta', index: 0, text: t }); ev({ type: 'block-stop', index: 0 }); };
      if (w.id === 'ws-helptech') {
        ev({ type: 'user-message', text: 'comment tu monitor ?' });
        say("Avec un script bash qui tourne en arrière-plan dans ma session et qui lit Linear toutes les 2 min. Dernière lecture à 14h29 : 9 tickets ouverts, aucun à prendre, aucune erreur.\n\n- **Il lit les tickets HelpTech ouverts et leurs commentaires, uniquement sur Linear.**\n- **Quand il trouve un ticket, le script s'arrête, ce qui me réveille.**\n- **Il me réveille aussi au bout de 2 h pour que je le relance, et à 19h pour la fin.**");
      } else { ev({ type: 'user-message', text: 'suis ça pour moi' }); say('Je te préviens dès que ça bouge.'); }
      ev({ type: 'turn-end', sessionId: 'p-' + w.id, costUsd: 0.42, numTurns: 3, durationMs: 38000, contextUsedTokens: 68000, contextWindow: 200000, usage: { inputTokens: 12000, outputTokens: 4200, cacheCreationInputTokens: 900, cacheReadInputTokens: 51000 } });
    }
  }, 1200);
};
seed();
