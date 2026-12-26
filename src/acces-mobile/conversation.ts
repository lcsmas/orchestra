// The phone's conversation screen + the live stream (#337), in design V1 « Boîte de réception » (#335 pick, #340). A separate
// static asset so the shell (page.ts) only routes to it. Rendering is textContent-only: agent and user text can contain anything,
// it must never become markup. The stream is read with fetch() (EventSource cannot send the bearer header, and the token must
// never travel in a URL). Class names the e2e rig and tests read (conv-lines, [data-kind], ask-opt[data-label], ask-submit,
// conv-input, conv-send, conv-compose[data-state], conv-send-error, conv-stop, msg-rw, rw-pop[data-state], rw-go, rw-cancel, rw-note, conv-ac, ac-row[data-name], conv-archive, ar-pop[data-state], ar-go, ar-cancel, ar-err) are part of the
// contract — the V1 classes ride beside them.

import { parseMarkdown } from '../shared/mini-markdown.ts';
import { splitReply } from '../shared/reply-segments.ts';
import { BLOC_HEIGHT_TAG, BLOC_MAX_HEIGHT_PX } from '../shared/bloc-html-document.ts';
import { TOOL_GLYPH } from '../shared/tool-line.ts';
import { COMPOSER_KIT_JS } from './composer-kit.ts';

export const CONVERSATION_JS = `(function () {
  'use strict';
  // The Markdown parser (shared/mini-markdown.ts, unit-tested) — self-contained, so its source can be injected as is.
  var mdParse = (${parseMarkdown.toString()});
  // The shared reader of a reply (shared/reply-segments.ts, FI-1, unit-tested) — ONE self-contained function, injected the same way (#421).
  var splitReply = (${splitReply.toString()});
  var KEY = 'orchestra.accesMobile.token';
  function token() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function auth() { return { Authorization: 'Bearer ' + token() }; }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  // Attachments + the \`/\` menu: composer-kit.ts, shared with the « Nouveau workspace » form.
  var kit = (${COMPOSER_KIT_JS})(el, auth);

  // ---- live stream: one per page, shared by the list and the conversation ----
  var handlers = [];
  var backoff = 1000;
  var ctrl = null;
  // A stream that stops delivering bytes without ending (a half-open connection, a proxy that lost its upstream) would leave the page
  // « en ligne » on a dead feed: main pings every 25 s, so 60 s of silence = dead — drop it and reconnect.
  var STALL_MS = 60000;
  function onStream(fn) { handlers.push(fn); }
  function emit(m) { handlers.forEach(function (h) { h(m); }); }
  function connect() {
    if (!token()) return;
    if (ctrl) ctrl.abort();
    var c = new AbortController(); ctrl = c;
    var lastByte = Date.now(), stalled = false;
    var dog = setInterval(function () {
      if (ctrl !== c) { clearInterval(dog); return; }
      if (Date.now() - lastByte > STALL_MS) { clearInterval(dog); stalled = true; c.abort(); }
    }, 5000);
    fetch('/api/stream', { headers: auth(), cache: 'no-store', signal: c.signal }).then(function (r) {
      if (!r.ok || !r.body) { var er = new Error('status ' + r.status); er.status = r.status; throw er; }
      var healthy = false;
      var reader = r.body.getReader(); var dec = new TextDecoder(); var buf = '';
      function pump() {
        return reader.read().then(function (x) {
          if (x.done) throw new Error('ended');
          lastByte = Date.now();
          buf += dec.decode(x.value, { stream: true });
          var i;
          while ((i = buf.indexOf('\\n\\n')) >= 0) {
            var block = buf.slice(0, i); buf = buf.slice(i + 2);
            // Only a REAL message proves main is behind the stream (the server answers 200 even when main is gone): reset the
            // backoff then, and catch up — on EVERY healthy (re)connect, the first one too (a page loaded during an outage).
            if (!healthy && block !== ': open') {
              healthy = true; backoff = 1000;
              emit({ t: 'resume' });
            }
            if (block.indexOf('data: ') === 0) {
              try { emit(JSON.parse(block.slice(6))); } catch (e) {}
            }
          }
          return pump();
        });
      }
      return pump();
    }).catch(function (e) {
      clearInterval(dog);
      if (c.signal.aborted && !stalled) return; // replaced by a newer connect()
      // a refused token (401) is told at once — the list then says « Jeton refusé » and offers pairing (not at the next 30 s poll)
      emit({ t: 'down', status: e && e.status });
      setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 15000);
    });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { backoff = 1000; connect(); emit({ t: 'resume' }); } });

  // ---- conversation screen ----
  var root = null, current = null, meta = null, version = -1, inflight = false, again = false, lastFetch = 0, lastConv = null;
  var STATE = ${JSON.stringify(TOOL_GLYPH)}; // the desktop's tool lines read the same map (shared/tool-line.ts)
  // Markdown → DOM, textContent only (the parser returns plain strings; nothing becomes markup). Links: http(s) only.
  function spansInto(parent, spans) {
    spans.forEach(function (s) {
      var n;
      if (s.t === 'b') n = spansInto(el('strong'), s.spans || []);
      else if (s.t === 'i') n = spansInto(el('em'), s.spans || []);
      else if (s.t === 'code') n = el('code', null, s.text);
      else if (s.t === 'a' && /^https?:\\/\\//.test(s.href)) { n = el('a', null, s.text); n.href = s.href; n.target = '_blank'; n.rel = 'noopener noreferrer'; }
      else n = document.createTextNode(s.text);
      parent.appendChild(n);
    });
    return parent;
  }
  function mdList(b) {
    var n = el(b.t);
    if (b.start) n.start = b.start;
    b.items.forEach(function (it) { var li = spansInto(el('li'), it.spans); (it.sub || []).forEach(function (x) { li.appendChild(mdList(x)); }); n.appendChild(li); });
    return n;
  }
  function mdBlocks(text) {
    var out = [];
    var blocks;
    try { blocks = mdParse(text); } catch (e) { blocks = [{ t: 'p', spans: [{ t: 'text', text: text }] }]; }
    blocks.forEach(function (b) {
      var n;
      if (b.t === 'p') n = spansInto(el('p'), b.spans);
      else if (b.t === 'h') n = spansInto(el('p', 'mdh mdh' + Math.min(b.level, 4)), b.spans);
      else if (b.t === 'code') { n = el('pre'); n.appendChild(el('code', null, b.text)); }
      else if (b.t === 'ul' || b.t === 'ol') n = mdList(b);
      else if (b.t === 'quote') n = spansInto(el('blockquote'), b.spans);
      else if (b.t === 'table') { var wrap = el('div', 'mdt'); var t = el('table'); b.rows.forEach(function (r, ri) { var tr = el('tr'); r.forEach(function (c) { tr.appendChild(spansInto(el(ri === 0 ? 'th' : 'td'), c)); }); t.appendChild(tr); }); wrap.appendChild(t); n = wrap; }
      else if (b.t === 'hr') n = el('hr');
      if (n) out.push(n);
    });
    return out;
  }
  function md(text) {
    var frag = document.createDocumentFragment();
    mdBlocks(text).forEach(function (n) { frag.appendChild(n); });
    return frag;
  }
  function acct(name) { return el('span', 'acct a-' + String(name).replace(/[^a-z0-9-]/gi, '').toLowerCase(), name); }

  // ---- #421: bloc HTML in an assistant reply (ADR 0011) ----
  // A closed bloc is framed from /bloc/<id> (the route's own policy + sandbox="allow-scripts": opaque origin, no token, no API). The id is
  // minted lazily, when the bloc nears the screen. A frame must survive the page's re-render (moving an iframe reloads it): its host
  // node, and the row holding it, are KEPT and the list is reconciled around them.
  var BLOC_MIN_H = 24, BLOC_MAX_H = ${BLOC_MAX_HEIGHT_PX}, BLOC_TAG = ${JSON.stringify(BLOC_HEIGHT_TAG)}, BLOC_REPORT_MS = 8000;
  var blocs = Object.create(null);   // key -> { host, frame, title, source, raw, state, timer }
  var blocRows = Object.create(null); // line id -> the persistent row element of a reply that holds a live frame
  var blocUsed = null, blocRowUsed = null, blocIO = null;
  function blocHash(t) { var h = 5381, i; for (i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + '.' + t.length; }
  function blocCode(rec) { // failure (or a refusal) ⇒ the source as a code block: nothing is ever lost
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
    rec.state = 'code'; rec.frame = null;
    rec.host.textContent = ''; rec.host.className = 'bloc bloc-code'; rec.host.dataset.state = 'code';
    mdBlocks(rec.raw).forEach(function (n) { rec.host.appendChild(n); });
  }
  function blocHeight(rec, h) {
    var se = document.scrollingElement || document.documentElement;
    var nb = se.scrollHeight - se.scrollTop - se.clientHeight < 120;
    var f = rec.frame; if (!f) return;
    if (rec.state !== 'ready') {
      if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
      rec.state = 'ready'; rec.host.className = 'bloc bloc-ready'; rec.host.dataset.state = 'ready';
      var w = rec.host.querySelector('.bloc-t'); if (w) rec.host.removeChild(w);
    }
    f.style.height = Math.max(BLOC_MIN_H, Math.min(BLOC_MAX_H, Math.ceil(h))) + 'px';
    if (nb) se.scrollTop = se.scrollHeight;
  }
  // The height only comes from a script INSIDE the frame; accepted solely from a frame this page created, and clamped.
  var blocListening = false; // the listener exists only once a page has a bloc
  function blocListen() {
    if (blocListening) return;
    blocListening = true;
    window.addEventListener('message', function (ev) {
      var d = ev && ev.data;
      if (!d || typeof d !== 'object' || d[BLOC_TAG] !== 1 || typeof d.h !== 'number' || !isFinite(d.h)) return;
      for (var k in blocs) { var r = blocs[k]; if (r.frame && ev.source === r.frame.contentWindow) { blocHeight(r, d.h); return; } }
    });
  }
  function blocLoad(key, rec) {
    if (rec.state !== 'wait') return;
    rec.state = 'minting';
    fetch('/api/bloc', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, auth()), body: JSON.stringify({ source: rec.source }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { return j; }, function () { return null; })
      .then(function (j) {
        if (blocs[key] !== rec) return; // pruned while the id was being minted
        if (!j || j.ok !== true || typeof j.path !== 'string' || !/^\\/bloc\\/[A-Za-z0-9_-]{32}$/.test(j.path)) return blocCode(rec); // only OUR route is ever framed
        var f = document.createElement('iframe');
        f.className = 'bloc-frame'; // laid out (0 high, invisible) until its first height report: a display:none frame has no layout to measure
        f.setAttribute('sandbox', 'allow-scripts'); f.setAttribute('title', rec.title); f.setAttribute('referrerpolicy', 'no-referrer');
        rec.frame = f; rec.state = 'frame'; rec.host.dataset.state = 'frame';
        rec.host.appendChild(f);
        f.src = j.path;
        var armed = function () { // a backgrounded page suspends the frame's load: the deadline only runs while the page is visible
          rec.timer = 0;
          if (blocs[key] !== rec || rec.state !== 'frame') return;
          if (document.hidden) { rec.timer = setTimeout(armed, BLOC_REPORT_MS); return; }
          blocCode(rec);
        };
        rec.timer = setTimeout(armed, BLOC_REPORT_MS);
      });
  }
  function blocWatch(key, rec) {
    if (typeof IntersectionObserver !== 'function') return blocLoad(key, rec);
    if (!blocIO) blocIO = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting && e.target.blocRec) { blocIO.unobserve(e.target); blocLoad(e.target.blocRec.key, e.target.blocRec.rec); } });
    }, { rootMargin: '800px 0px' });
    rec.host.blocRec = { key: key, rec: rec };
    blocIO.observe(rec.host);
  }
  function blocHost(key, seg) {
    var rec = blocs[key];
    if (!rec) {
      blocListen();
      var host = el('div', 'bloc bloc-wait'); host.dataset.state = 'wait'; host.setAttribute('role', 'group'); host.setAttribute('aria-label', seg.title);
      host.appendChild(el('span', 'bloc-t', seg.title));
      rec = blocs[key] = { host: host, frame: null, title: seg.title, source: seg.source, raw: seg.raw, state: 'wait', timer: 0 };
      blocWatch(key, rec);
    }
    blocUsed[key] = true;
    return rec.host;
  }
  function blocForget(key) {
    var r = blocs[key]; if (!r) return;
    if (r.timer) clearTimeout(r.timer);
    if (blocIO && r.host.blocRec) blocIO.unobserve(r.host);
    delete blocs[key];
  }
  function blocPrune() { for (var k in blocs) if (!blocUsed[k]) blocForget(k); for (var i in blocRows) if (!blocRowUsed[i]) delete blocRows[i]; }
  function blocReset() { for (var k in blocs) blocForget(k); blocRows = Object.create(null); }
  // Put seq under parent WITHOUT touching a node that is already there in order (an iframe that is removed and re-inserted reloads).
  function reconcile(parent, seq) {
    var keep = new Set(seq), cur = parent.firstChild, nx;
    seq.forEach(function (t) {
      while (cur && cur !== t && !keep.has(cur)) { nx = cur.nextSibling; parent.removeChild(cur); cur = nx; }
      if (cur === t) cur = cur.nextSibling; else parent.insertBefore(t, cur);
    });
    while (cur) { nx = cur.nextSibling; parent.removeChild(cur); cur = nx; }
  }
  // The row of one assistant reply. A reply without a bloc is exactly what it was (the caller's path); with blocs: prose through the markdown
  // reader, a closed bloc ⇒ its frame host, a bloc still being written ⇒ a placeholder carrying its title, anything else ⇒ a code block.
  function assistantBlocRow(l, on) {
    var segs; try { segs = splitReply(l.text); } catch (e) { return null; }
    if (!segs.some(function (sg) { return sg.kind !== 'prose'; })) return null;
    var n = 0, kids = [], live = false;
    segs.forEach(function (sg) {
      if (sg.kind === 'prose') { mdBlocks(sg.text).forEach(function (x) { kids.push(x); }); return; }
      if (sg.kind === 'bloc' && on) { kids.push(blocHost(l.id + ':' + (n++) + ':' + blocHash(sg.source), sg)); live = true; return; }
      if (sg.kind === 'bloc-pending' && on && l.streaming) {
        var ph = el('div', 'bloc bloc-pending', sg.title); ph.dataset.state = 'pending'; ph.setAttribute('role', 'status'); kids.push(ph); return;
      }
      var cb = el('div', 'bloc bloc-code'); cb.dataset.state = 'code'; mdBlocks(sg.raw).forEach(function (x) { cb.appendChild(x); }); kids.push(cb);
    });
    var row = live && blocRows[l.id] ? blocRows[l.id] : el('div', '');
    row.className = 'msg assistant a md' + (l.streaming ? ' streaming' : '');
    if (live) { blocRows[l.id] = row; blocRowUsed[l.id] = true; reconcile(row, kids); }
    else kids.forEach(function (x) { row.appendChild(x); });
    return row;
  }

  // A thinking block: one line among the tool lines, a tap opens its summary. The list is rebuilt on every fetch, so what is open is kept by id.
  var thinkOpen = Object.create(null);
  function thinkRow(l) {
    var row = el('div', 'think' + (l.running ? ' running' : ''));
    var head = el(l.running ? 'div' : 'button', 'tl th');
    head.appendChild(el('span', 'tg', '✻')); head.appendChild(el('span', 'th-t', l.title));
    row.appendChild(head);
    if (l.running) return row;
    head.type = 'button';
    var line = el('span', 'th-x', l.text.slice(0, 400).replace(/[\`*]/g, '').replace(/\\s+/g, ' ').trim()), body = null;
    function paint() {
      var on = !!thinkOpen[l.id];
      head.setAttribute('aria-expanded', on ? 'true' : 'false');
      if (on) { if (line.parentNode) head.removeChild(line); body = el('div', 'think-b md'); body.appendChild(md(l.text)); row.appendChild(body); }
      else { if (body) row.removeChild(body); body = null; head.appendChild(line); }
    }
    head.addEventListener('click', function () { thinkOpen[l.id] = !thinkOpen[l.id]; paint(); });
    paint();
    return row;
  }

  // Another agent's message (#1213): the desktop's compact row — sender and first line, the whole text on a tap.
  function peerRow(l) {
    var row = el('div', 'peer-row');
    var head = el('button', 'tl ph'); head.type = 'button';
    head.appendChild(el('span', 'tg', '⇄')); head.appendChild(el('span', 'ph-from', l.from));
    var line = el('span', 'ph-x', l.text.slice(0, 400).replace(/\\s+/g, ' ').trim()), body = null;
    function paint() {
      var on = !!thinkOpen[l.id];
      head.setAttribute('aria-expanded', on ? 'true' : 'false');
      if (on) { if (line.parentNode) head.removeChild(line); body = el('div', 'peer-b', l.text); row.appendChild(body); }
      else { if (body) row.removeChild(body); body = null; head.appendChild(line); }
    }
    head.addEventListener('click', function () { thinkOpen[l.id] = !thinkOpen[l.id]; paint(); });
    row.appendChild(head);
    paint();
    return row;
  }

  function render(c) {
    lastConv = c;
    var list = root.querySelector('.conv-lines');
    // The PAGE scrolls (not the list): open at the END — the latest messages and the question are what matter (Lucas,
    // 2026-10-12) — and follow new messages only while the reader is already near the bottom.
    var se = document.scrollingElement || document.documentElement;
    var nearBottom = se.scrollHeight - se.scrollTop - se.clientHeight < 120;
    var out = []; blocUsed = Object.create(null); blocRowUsed = Object.create(null);
    var blocOn = c.blocHtml !== false; // the setting, per fetch (main): off ⇒ every bloc is a code block
    if (c.truncated) out.push(el('div', 'conv-more', c.truncated + ' messages plus anciens sur le bureau'));
    var tools = null; // consecutive tool lines share one compact block (V1)
    c.lines.forEach(function (l) {
      var row;
      if (l.kind === 'tool' || l.kind === 'command' || l.kind === 'thinking') {
        if (!tools) { tools = el('div', 'tools'); out.push(tools); }
        if (l.kind === 'thinking') { row = thinkRow(l); row.dataset.kind = l.kind; row.dataset.id = l.id; tools.appendChild(row); return; }
        row = el('div', 'tool tl ' + l.state);
        row.appendChild(el('span', 'tg', STATE[l.state]));
        row.appendChild(document.createTextNode(' ' + l.label));
        row.dataset.kind = l.kind; row.dataset.id = l.id;
        tools.appendChild(row);
        return;
      }
      tools = null;
      if (l.kind === 'user') { row = l.from ? peerRow(l) : el('div', 'msg user u' + (l.waiting ? ' waiting' : ''), l.text); if (l.attachments && l.attachments.length) row.appendChild(el('div', 'msg-atts', attLabel(l.attachments))); if (l.waiting) row.appendChild(el('div', 'msg-atts', 'En attente : lu dès la fin des outils en cours')); }
      else if (l.kind === 'assistant') {
        row = l.text.indexOf('html-render') >= 0 ? assistantBlocRow(l, blocOn) : null;
        if (!row) { row = el('div', 'msg assistant a md' + (l.streaming ? ' streaming' : '')); row.appendChild(md(l.text)); }
      }
      else row = el('div', 'notice' + (l.error ? ' error' : ''), l.text);
      row.dataset.kind = l.kind; row.dataset.id = l.id;
      out.push(row);
      // Rewind (the desktop bubble's ↺): offered on a turn that has a target, never mid-turn (main refuses it too).
      if (l.kind === 'user' && l.rewindId && !c.running) {
        if (rw.id === l.rewindId) out.push(rewindPanel(l.rewindId));
        else {
          var rb = el('button', 'msg-rw', '↺ Revenir ici'); rb.type = 'button'; rb.dataset.rewind = l.rewindId;
          rb.addEventListener('click', function () { openRewind(l.rewindId); });
          out.push(rb);
        }
      }
    });
    blocPrune();
    if (Object.keys(blocRowUsed).length) reconcile(list, out);
    else { list.textContent = ''; out.forEach(function (n) { list.appendChild(n); }); }
    var asks = root.querySelector('.conv-asks'); asks.textContent = '';
    c.asks.forEach(function (a) {
      var box = el('div', a.kind === 'askUser' ? 'ask' : 'ask elic'); box.dataset.kind = a.kind;
      if (a.kind === 'askUser') renderAskUser(box, a);
      else if (a.kind === 'permission') renderPermission(box, a);
      else {
        box.appendChild(el('div', 'elic-h', 'Demande d’un serveur MCP'));
        box.appendChild(el('p', 'ask-q', a.title));
        box.appendChild(el('div', 'desk', 'À traiter sur le bureau'));
      }
      asks.appendChild(box);
    });
    if (c.running && rw.id && !rw.busy) dropRewind(); // a turn started: the confirmation would be refused anyway
    var running = root.querySelector('.conv-running'); running.hidden = !c.running;
    if (!c.running) { stopping = false; running.querySelector('.conv-stop-msg').textContent = ''; }
    var stopBtn = running.querySelector('.conv-stop'); stopBtn.disabled = stopping; stopBtn.textContent = stopping ? 'Arrêt…' : '■ Arrêter';
    drawArchive();
    var pill = root.querySelector('.pill');
    var waiting = c.asks.length > 0;
    pill.className = 'pill ' + (waiting ? 'wait' : c.running ? 'run' : 'idle');
    pill.textContent = waiting ? 'en attente' : c.running ? 'en cours' : 'inactif';
    root.dataset.version = String(c.version);
    if (nearBottom || version < 0) se.scrollTop = se.scrollHeight;
    version = c.version;
  }

  // #339: answering an AskUserQuestion. The selection survives re-renders (every stream announcement redraws the screen).
  var picks = Object.create(null); // requestId -> question -> { labels: [], other: '' } — no prototype: a question may be named anything
  var status = Object.create(null); // requestId -> { text, sending }
  function renderPermission(box, a) {
    var ss = status[a.requestId] || (status[a.requestId] = { text: '', sending: false });
    box.appendChild(el('div', 'ask-h', 'Permission'));
    box.appendChild(el('p', 'ask-q', a.title));
    var said = el('div', 'ask-status', ss.text); said.setAttribute('role', 'status');
    var row = el('div', 'ask-opts'); var btns = [];
    function send(behavior) {
      ss.sending = true; btns.forEach(function (b) { b.disabled = true; }); said.textContent = 'Envoi…';
      fetch('/api/permission?id=' + encodeURIComponent(current) + '&request=' + encodeURIComponent(a.requestId), { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, auth()), body: JSON.stringify({ behavior: behavior }) })
        .then(function (r) { return r.ok ? r.json() : { ok: false, error: r.status === 401 ? 'Jeton refusé.' : r.status === 429 ? 'Trop d’envois en cours, réessaie.' : 'Orchestra injoignable : la réponse n’est peut-être pas partie.' }; })
        .then(function (res) { ss.text = res && res.ok ? 'Réponse envoyée.' : ((res && res.error) || 'Échec.'); box.dataset.state = res && res.ok ? 'answered' : 'error'; said.textContent = ss.text; fetchConv(); })
        .catch(function () { ss.text = 'Réseau coupé : la réponse n’est peut-être pas partie.'; said.textContent = ss.text; })
        .then(function () { ss.sending = false; btns.forEach(function (b) { b.disabled = false; }); });
    }
    [['allow', 'Autoriser'], ['deny', 'Refuser']].forEach(function (p) {
      var b = el('button', 'ask-submit btn perm-' + p[0], p[1]); b.type = 'button'; b.disabled = ss.sending;
      b.addEventListener('click', function () { send(p[0]); });
      btns.push(b); row.appendChild(b);
    });
    box.appendChild(row); box.appendChild(said);
  }

  function renderAskUser(box, a) {
    var st = picks[a.requestId] || (picks[a.requestId] = Object.create(null));
    var ss = status[a.requestId] || (status[a.requestId] = { text: '', sending: false });
    box.appendChild(el('div', 'ask-h', a.questions.length > 1 ? a.questions.length + ' questions' : 'Question'));
    var syncs = [];
    a.questions.forEach(function (q) {
      var cur = st[q.question] || (st[q.question] = { labels: [], other: '' });
      if (q.header && a.questions.length > 1) box.appendChild(el('div', 'ask-hd', q.header));
      box.appendChild(el('h3', 'ask-q', q.question));
      var opts = el('div', 'ask-opts');
      q.options.forEach(function (o, i) {
        var b = el('button', 'ask-opt opt'); b.type = 'button'; b.dataset.label = o.label;
        b.appendChild(el('span', 'n', String(i + 1)));
        var ot = el('span', 'ot'); ot.appendChild(el('b', null, o.label)); if (o.description) ot.appendChild(el('small', null, o.description));
        b.appendChild(ot);
        if (cur.labels.indexOf(o.label) >= 0) b.className += ' picked';
        b.addEventListener('click', function () {
          var k = cur.labels.indexOf(o.label);
          if (q.multiSelect) { if (k >= 0) cur.labels.splice(k, 1); else cur.labels.push(o.label); }
          else { cur.labels = k >= 0 ? [] : [o.label]; cur.other = ''; }
          if (lastConv) render(lastConv);
        });
        opts.appendChild(b);
      });
      box.appendChild(opts);
      var other = el('input', 'ask-other other'); other.placeholder = 'Autre réponse…'; other.value = cur.other; other.maxLength = 2000;
      other.addEventListener('input', function () {
        cur.other = other.value;
        if (!q.multiSelect && other.value.trim() && cur.labels.length) { cur.labels = []; opts.querySelectorAll('.picked').forEach(function (p) { p.className = p.className.replace(' picked', ''); }); }
        syncs.forEach(function (f) { f(); });
      });
      box.appendChild(other);
    });
    var submit = el('button', 'ask-submit btn', 'Répondre'); submit.type = 'button';
    var said = el('div', 'ask-status', ss.text); said.setAttribute('role', 'status');
    function answers() {
      var out = Object.create(null); var complete = true;
      a.questions.forEach(function (q) {
        var cur = st[q.question]; var l = cur.labels.slice();
        if (cur.other.trim()) { if (q.multiSelect) l.push(cur.other.trim()); else l = [cur.other.trim()]; }
        if (!l.length) complete = false;
        out[q.question] = l;
      });
      return complete ? out : null;
    }
    function sync() { submit.disabled = !answers() || ss.sending; }
    syncs.push(sync);
    submit.addEventListener('click', function () {
      var ans = answers(); if (!ans) return;
      ss.sending = true; sync(); said.textContent = 'Envoi…';
      fetch('/api/answer?id=' + encodeURIComponent(current) + '&request=' + encodeURIComponent(a.requestId), { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, auth()), body: JSON.stringify({ answers: ans }) })
        .then(function (r) { return r.ok ? r.json() : { ok: false, error: r.status === 401 ? 'Jeton refusé.' : r.status === 429 ? 'Trop d’envois en cours, réessaie.' : 'Orchestra injoignable : la réponse n’est peut-être pas partie.' }; })
        .then(function (res) { ss.text = res && res.ok ? 'Réponse envoyée.' : ((res && res.error) || 'Échec.'); box.dataset.state = res && res.ok ? 'answered' : 'error'; said.textContent = ss.text; fetchConv(); })
        .catch(function () { ss.text = 'Réseau coupé : la réponse n’est peut-être pas partie.'; said.textContent = ss.text; })
        .then(function () { ss.sending = false; sync(); });
    });
    sync();
    box.appendChild(submit); box.appendChild(said);
  }

  // ---- interrupt: the desktop's ■ / Esc. The bar shows while a turn runs; it hides itself when the turn ends. ----
  var stopping = false;
  function interrupt(id, bar) {
    if (stopping) return;
    stopping = true; bar.querySelector('.conv-stop').disabled = true; bar.querySelector('.conv-stop').textContent = 'Arrêt…';
    var said = bar.querySelector('.conv-stop-msg'); said.textContent = '';
    fetch('/api/interrupt?id=' + encodeURIComponent(id), { method: 'POST', headers: auth() })
      .then(function (r) { return r.ok ? r.json() : { ok: false, error: r.status === 401 ? 'Jeton refusé.' : r.status === 429 ? 'Trop d’actions en cours, réessaie.' : 'Orchestra injoignable : l’arrêt n’est peut-être pas parti.' }; })
      .then(null, function () { return { ok: false, error: 'Réseau coupé : l’arrêt n’est peut-être pas parti.' }; })
      .then(function (res) {
        if (id !== current) return;
        if (res && res.ok) { fetchConv(); return; } // the bar hides itself when the turn end arrives
        stopping = false; said.textContent = (res && res.error) || 'Échec de l’arrêt.';
        var b = bar.querySelector('.conv-stop'); b.disabled = false; b.textContent = '■ Arrêter';
      });
  }

  // ---- rewind: undo a user turn and everything after it, restore the files it touched, its text back in the field ----
  var rw = { id: null }; // { id, preview, busy, error } — survives the re-renders every stream announcement causes
  var composerTa = null, rwNote = null;
  // A previewed rewind walked away from is told to main: it counts an abandon (#1047). Never the one being applied.
  function dropRewind() {
    var p = rw;
    rw = { id: null };
    if (p.id && !p.busy) fetch('/api/rewind-cancel?id=' + encodeURIComponent(p.ws) + '&rewind=' + encodeURIComponent(p.id), { method: 'POST', headers: auth(), keepalive: true }).then(null, function () {});
  }
  function rwPost(path, rewindId) {
    return fetch('/api/' + path + '?id=' + encodeURIComponent(current) + '&rewind=' + encodeURIComponent(rewindId), { method: 'POST', headers: auth() })
      .then(function (r) {
        if (r.status === 401) return { ok: false, error: 'Jeton refusé : re-scanne le QR code.' };
        if (r.status === 429) return { ok: false, error: 'Trop d’actions en cours, réessaie dans un instant.' };
        if (!r.ok) return { ok: false, error: 'Orchestra injoignable : vérifie la conversation avant de réessayer.' };
        return r.json();
      });
  }
  function describePreview(p) {
    if (!p) return 'Vérification des fichiers…';
    if (!p.canRewind) return 'Les fichiers resteront tels quels (pas d’instantané pour ce message).';
    var n = (p.filesChanged || []).length;
    if (!n) return 'Aucun fichier à restaurer.';
    return 'Restaure ' + n + ' fichier' + (n > 1 ? 's' : '') + ' (+' + (p.insertions || 0) + '/−' + (p.deletions || 0) + ').';
  }
  function openRewind(rewindId) {
    var id = current;
    rw = { id: rewindId, ws: id, preview: null, busy: false, error: '' };
    if (rwNote) rwNote.textContent = '';
    if (lastConv) render(lastConv);
    rwPost('rewind-preview', rewindId)
      .then(null, function () { return { ok: false, error: 'Réseau coupé.' }; })
      .then(function (res) {
        if (id !== current || rw.id !== rewindId || rw.busy) return;
        rw.preview = (res && res.ok && res.preview) || { canRewind: false };
        if (!(res && res.ok)) rw.error = (res && res.error) || '';
        if (lastConv) render(lastConv);
      });
  }
  function rewindPanel(rewindId) {
    var box = el('div', 'rw-pop'); box.dataset.state = rw.busy ? 'busy' : rw.error ? 'error' : 'confirm'; box.dataset.rewind = rewindId;
    box.appendChild(el('b', 'rw-t', 'Revenir à ce message ?'));
    box.appendChild(el('p', 'rw-b', 'Ce message et tout ce qui suit sont retirés de la conversation ; son texte revient dans le champ pour le modifier et le renvoyer.'));
    box.appendChild(el('p', 'rw-files', describePreview(rw.preview)));
    if (rw.error) box.appendChild(el('p', 'rw-err', rw.error));
    var act = el('div', 'rw-act');
    var no = el('button', 'rw-cancel', 'Annuler'); no.type = 'button'; no.disabled = rw.busy;
    no.addEventListener('click', function () { dropRewind(); if (lastConv) render(lastConv); });
    var go = el('button', 'rw-go', rw.busy ? 'Retour…' : 'Revenir ici'); go.type = 'button'; go.disabled = rw.busy;
    go.addEventListener('click', function () { confirmRewind(rewindId); });
    act.appendChild(no); act.appendChild(go); box.appendChild(act);
    return box;
  }
  function confirmRewind(rewindId) {
    if (rw.busy) return;
    var id = current;
    rw.busy = true; rw.error = ''; if (lastConv) render(lastConv);
    rwPost('rewind', rewindId)
      .then(null, function () { return { ok: false, error: 'Réseau coupé : vérifie la conversation avant de réessayer.' }; })
      .then(function (res) {
        if (id !== current) return;
        if (res && res.ok) {
          rw = { id: null };
          // Edit-and-retry, like the desktop: the undone prompt returns to the field (never over a draft the human is typing).
          if (composerTa && res.text && !composerTa.value.trim()) { composerTa.value = res.text; composerTa.dispatchEvent(new Event('input')); }
          if (rwNote) rwNote.textContent = res.filesError ? 'Conversation rembobinée. Fichiers laissés tels quels — ' + res.filesError : 'Conversation rembobinée.';
        } else { rw.busy = false; rw.error = (res && res.error) || 'Échec du retour en arrière.'; }
        if (lastConv) render(lastConv);
        fetchConv();
      });
  }

  // ---- archive: the desktop sidebar's archive (session stopped, subtree archived, worktree kept), behind a confirmation ----
  var ar = { open: false }; // { open, busy, error } — survives the re-renders
  var arBelow = 0; // agents under this one in the list: archived with it
  function drawArchive() {
    var slot = root && root.querySelector('.conv-ar');
    if (!slot) return;
    slot.textContent = '';
    var btn = root.querySelector('.conv-archive'); if (btn) btn.disabled = !!ar.open;
    if (!ar.open) return;
    var box = el('div', 'ar-pop'); box.dataset.state = ar.busy ? 'busy' : ar.error ? 'error' : 'confirm';
    box.appendChild(el('b', 'ar-t', 'Archiver ce workspace ?'));
    box.appendChild(el('p', 'ar-b', 'La session de l’agent est arrêtée ; le worktree et la branche sont gardés. Il se restaure depuis le bureau.'));
    if (arBelow > 0) box.appendChild(el('p', 'ar-below', arBelow === 1 ? 'L’agent sous lui est archivé aussi.' : 'Les ' + arBelow + ' agents sous lui sont archivés aussi.'));
    if (lastConv && lastConv.running) box.appendChild(el('p', 'ar-run', 'L’agent travaille : son tour en cours sera interrompu.'));
    if (ar.error) box.appendChild(el('p', 'ar-err', ar.error));
    var act = el('div', 'rw-act');
    var no = el('button', 'ar-cancel', 'Annuler'); no.type = 'button'; no.disabled = !!ar.busy;
    no.addEventListener('click', function () { ar = { open: false }; drawArchive(); });
    var go = el('button', 'ar-go', ar.busy ? 'Archivage…' : 'Archiver'); go.type = 'button'; go.disabled = !!ar.busy;
    go.addEventListener('click', confirmArchive);
    act.appendChild(no); act.appendChild(go); box.appendChild(act);
    slot.appendChild(box);
  }
  function confirmArchive() {
    if (ar.busy) return;
    var id = current;
    ar.busy = true; ar.error = ''; drawArchive();
    fetch('/api/archive?id=' + encodeURIComponent(id), { method: 'POST', headers: auth() })
      .then(function (r) {
        if (r.status === 401) return { ok: false, error: 'Jeton refusé : re-scanne le QR code.' };
        if (r.status === 429) return { ok: false, error: 'Trop d’actions en cours, réessaie dans un instant.' };
        if (!r.ok) return { ok: false, error: 'Orchestra injoignable : le workspace est peut-être archivé, vérifie la liste.' };
        return r.json();
      })
      .then(null, function () { return { ok: false, error: 'Réseau coupé : le workspace est peut-être archivé, vérifie la liste.' }; })
      .then(function (res) {
        if (id !== current) return;
        if (res && res.ok) { location.hash = ''; return; } // back to the list, which no longer has it
        ar.busy = false; ar.error = (res && res.error) || 'Échec de l’archivage.'; drawArchive();
      });
  }

  function fetchConv() {
    if (!current) return;
    if (inflight) { again = true; return; }
    var wait = Math.max(0, 1000 - (Date.now() - lastFetch));
    inflight = true;
    setTimeout(function () {
      var id = current;
      // The human may have left the conversation while this timer waited: no fetch for « null », and the flag must be released (a stuck
      // inflight made every later refresh return early — the next conversation opened stayed blank until a reload; #375 rig). Nothing was
      // fetched, so the throttle clock is NOT moved (the next conversation's first paint must not wait for it) and a queued refresh is dropped.
      if (!id) { inflight = false; again = false; return; }
      lastFetch = Date.now();
      fetch('/api/conversation?id=' + encodeURIComponent(id), { headers: auth(), cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (c) {
          if (id !== current) return;
          var stEl = root.querySelector('.conv-state');
          if (c && c.ok) { stEl.textContent = ''; stEl.className = 'conv-state'; render(c); }
          else { stEl.textContent = c ? 'Workspace introuvable.' : 'Orchestra injoignable.'; stEl.className = 'conv-state offline'; }
        })
        // a failure answered AFTER the screen was emptied (back, then offline) must not throw in its own handler: that skipped the inflight reset below
        .catch(function () { if (id !== current) return; var stEl = root.querySelector('.conv-state'); stEl.textContent = 'Orchestra injoignable.'; stEl.className = 'conv-state offline'; })
        .then(function () { inflight = false; if (again) { again = false; fetchConv(); } });
    }, wait);
  }
  onStream(function (m) {
    if (!current) return;
    if ((m.t === 'conv' && m.id === current && m.v !== version) || m.t === 'resume') fetchConv();
  });

  // The bubble's line for files attached on the phone (Lucas 2026-10-12).
  function attLabel(kinds) {
    var i = kinds.filter(function (k) { return k === 'image'; }).length, p = kinds.length - i, out = [];
    if (i) out.push('🖼 ' + i + ' image' + (i > 1 ? 's' : ''));
    if (p) out.push('📄 ' + p + ' PDF');
    return out.join(' · ');
  }

  // #338: the composer — the message goes the desktop composer's way (queued if mid-turn). Never claims « sent » on a doubt.
  function composer(id) {
    var form = el('form', 'conv-compose cmp');
    var err = el('div', 'conv-send-error toast', ''); err.setAttribute('role', 'alert');
    var fld = el('div', 'fld');
    var ta = el('textarea', 'conv-input'); composerTa = ta; ta.rows = 1; ta.placeholder = 'Message à l’agent…'; ta.maxLength = 32000;
    var btn = el('button', 'conv-send send', '↑'); btn.type = 'submit'; btn.setAttribute('aria-label', 'Envoyer');
    var atts = kit.attachments({
      say: function (t) { err.textContent = t; },
      onChange: function () { syncBtn(); },
      onBusy: function (on) { if (on) form.dataset.attaching = '1'; else delete form.dataset.attaching; },
    });
    atts.watch(ta);
    function canSend() { return !!ta.value.trim() || atts.count() > 0; }
    function syncBtn() { btn.className = 'conv-send send' + (canSend() ? ' on' : ''); }
    var ac = kit.slashMenu(ta, function () { return '/api/skills?id=' + encodeURIComponent(id); });
    ta.addEventListener('input', function () { syncBtn(); ac.draw(); ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 140) + 'px'; });
    // A computer's keyboard: Enter sends, Shift+Enter breaks the line. A touch-first device (pointer: coarse — a phone) keeps Enter as a line break.
    var desk = !!window.matchMedia && !window.matchMedia('(pointer:coarse)').matches;
    ta.addEventListener('keydown', function (e) {
      if (!desk || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      if (form.requestSubmit) form.requestSubmit(); else btn.click();
    });
    fld.appendChild(atts.add); fld.appendChild(ta); fld.appendChild(btn);
    form.appendChild(err); form.appendChild(atts.tray); form.appendChild(ac.el); form.appendChild(fld); form.appendChild(atts.file);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var text = ta.value.trim();
      if (!canSend() || btn.disabled || atts.busy()) return;
      var payload = { text: text };
      if (atts.count()) payload.attachments = atts.payload();
      var body = JSON.stringify(payload);
      if (body.length > kit.ATTACH_BODY) { err.textContent = 'Pièces jointes trop lourdes (20 Mo max).'; form.dataset.state = 'error'; return; }
      btn.disabled = true; ta.disabled = true; atts.disable(true); err.textContent = ''; form.dataset.state = 'sending';
      fetch('/api/send?id=' + encodeURIComponent(id), { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, auth()), body: body })
        .then(function (r) {
          if (r.status === 401) return { ok: false, error: 'Jeton refusé : re-scanne le QR code.' };
          if (r.status === 413) return { ok: false, error: 'Pièces jointes trop lourdes (20 Mo max).' };
          if (r.status === 429) return { ok: false, error: 'Trop d’envois en cours, réessaie dans un instant.' };
          if (r.status === 502) return { ok: false, error: 'Orchestra injoignable : le message n’est peut-être pas parti, vérifie la conversation.' };
          if (!r.ok) return { ok: false, error: 'Refusé (' + r.status + ').' };
          return r.json();
        })
        .then(function (res) {
          if (res && res.ok) { ta.value = ''; atts.clear(); syncBtn(); ac.draw(); form.dataset.state = 'sent'; fetchConv(); }
          else { err.textContent = (res && res.error) || 'Échec de l’envoi.'; form.dataset.state = 'error'; }
        })
        .catch(function () { err.textContent = 'Réseau coupé : le message n’est peut-être pas parti, vérifie la conversation.'; form.dataset.state = 'error'; })
        .then(function () { btn.disabled = false; ta.disabled = false; atts.disable(false); });
    });
    return form;
  }

  function open(id, row, othersWaiting, below) {
    blocReset(); // a conversation opened over another (no close() between) must not keep the first one's frames
    current = id; meta = row || { name: id }; version = -1; dropRewind(); stopping = false; ar = { open: false }; arBelow = below > 0 ? below : 0;
    root = document.getElementById('conv');
    root.textContent = '';
    var head = el('div', 'ch');
    var back = el('button', 'conv-back back', '‹'); back.type = 'button'; back.setAttribute('aria-label', 'Workspaces');
    back.addEventListener('click', function () { location.hash = ''; });
    head.appendChild(back);
    if (othersWaiting) head.appendChild(el('span', 'bk', String(othersWaiting)));
    var ct = el('div', 'ct'); ct.appendChild(el('b', 'conv-title', meta.displayName || meta.name || id));
    var cs = el('div', 'cs');
    if (meta.group) cs.appendChild(el('span', null, meta.group + (meta.branch ? ' · ' + meta.branch : '')));
    if (meta.account) cs.appendChild(acct(meta.account));
    ct.appendChild(cs); head.appendChild(ct);
    head.appendChild(el('span', 'pill idle', 'inactif'));
    var arBtn = el('button', 'conv-archive', 'Archiver'); arBtn.type = 'button'; arBtn.setAttribute('aria-label', 'Archiver ce workspace');
    arBtn.addEventListener('click', function () { if (!ar.open) { ar = { open: true }; drawArchive(); } });
    head.appendChild(arBtn);
    root.appendChild(head);
    // A sheet over the screen, not a block in the page: a conversation opens scrolled to its END, so a panel under the header was
    // thousands of pixels above the human (Lucas 2026-10-21). A tap on the dimmed backdrop cancels.
    var arSlot = el('div', 'conv-ar'); arSlot.setAttribute('role', 'dialog');
    arSlot.addEventListener('click', function (e) { if (e && e.target === arSlot && ar.open && !ar.busy) { ar = { open: false }; drawArchive(); } });
    root.appendChild(arSlot);
    root.appendChild(el('div', 'conv-state', ''));
    var lines = el('div', 'conv-lines stream'); root.appendChild(lines);
    var running = el('div', 'conv-running working'); running.hidden = true;
    running.appendChild(el('span', 'conv-run-t', 'L’agent travaille…'));
    var stop = el('button', 'conv-stop', '■ Arrêter'); stop.type = 'button'; stop.setAttribute('aria-label', 'Arrêter le tour en cours');
    stop.addEventListener('click', function () { interrupt(id, running); });
    running.appendChild(stop); running.appendChild(el('span', 'conv-stop-msg', ''));
    root.appendChild(running);
    root.appendChild(el('div', 'conv-asks'));
    rwNote = el('div', 'rw-note', ''); rwNote.setAttribute('role', 'status'); root.appendChild(rwNote);
    root.appendChild(composer(id));
    root.dataset.id = id;
    root.hidden = false;
    fetch('/api/seen?id=' + encodeURIComponent(id), { method: 'POST', headers: auth() }).catch(function () {});
    fetchConv();
  }
  function close() { blocReset(); current = null; lastConv = null; version = -1; dropRewind(); stopping = false; ar = { open: false }; arBelow = 0; composerTa = null; rwNote = null; if (root) { root.hidden = true; root.textContent = ''; } }

  window.OrchestraConversation = { open: open, close: close, onStream: onStream, connect: connect };
})();
`;

/** The ONE stylesheet of the phone (V1 « Boîte de réception »): tokens from Orchestra's desktop agent view, dark; system fonts
 *  (no font files shipped). Ported from prototypes/acces-mobile-mockups/v1-boite/style.css (branch acces-mobile-mockups). */
export const CONVERSATION_CSS = `
.v1{--surface:#1a1f26;--raised:#1f242c;--sunken:#14181e;--hair:#262d37;--hair2:#353b45;--hairf:rgba(255,255,255,.055);--text:#eef1f5;--dim:#8f99a9;--faint:#737e92;--accent:#6ea8ff;--ink:#081022;--amber:#ffb62e;--yellow:#ffc857;--green:#5bd68b;--red:#ff6b6b;--violet:#9d8fff;--teal:#4fd1c5;--work:#f0b90b;--mono:ui-monospace,"SF Mono",Menlo,monospace}
*{box-sizing:border-box}
html,body{margin:0;background:#1a1f26}
/* the app draws under the iOS status bar (black-translucent): this strip keeps scrolled content (and the sticky header) out of it */
body.v1::before{content:"";position:fixed;top:0;left:0;right:0;height:env(safe-area-inset-top);background:var(--surface);z-index:40;pointer-events:none}
body.v1{background:var(--surface);color:var(--text);font:15px/1.4 -apple-system,system-ui,"Inter",sans-serif;-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent;-webkit-text-size-adjust:100%;text-size-adjust:100%}
.v1 button,.v1 input,.v1 textarea{font:inherit;color:inherit;background:none;border:0}
.v1 button{cursor:pointer}
.v1 [hidden]{display:none!important}
.v1 .col{min-height:100vh;display:flex;flex-direction:column;padding-top:env(safe-area-inset-top)}
.v1 ul{list-style:none;margin:0;padding:0}
.v1 h1,.v1 h2,.v1 h3,.v1 p{margin:0}
.v1 .top{padding:6px 20px 0}
.v1 .tt{display:flex;align-items:center;justify-content:space-between;height:42px}
.v1 h1{font-size:28px;font-weight:650;letter-spacing:-.025em}
.v1 .live{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dim)}
.v1 .live i{width:7px;height:7px;border-radius:50%;background:var(--green);box-shadow:0 0 8px rgba(91,214,139,.7)}
.v1 .live.off{color:var(--red)} .v1 .live.off i{background:var(--red);box-shadow:0 0 8px rgba(255,107,107,.7)}
.v1 .seg{display:flex;gap:8px;padding:10px 0 12px}
.v1 .seg button{display:flex;align-items:center;gap:7px;height:36px;padding:0 15px;border-radius:18px;border:1px solid var(--hair2);font-size:14.5px;font-weight:500;color:var(--dim)}
.v1 .seg button b{font-family:var(--mono);font-weight:500;font-size:12.5px;color:var(--faint)}
.v1 .seg button.on{background:#eef1f5;border-color:#eef1f5;color:#0a0b0d}
.v1 .seg button.on b{color:#3b4350}
.v1 .seg button b.hot{background:var(--amber);color:#1a1100;border-radius:9px;padding:1px 6px;font-weight:700}
.v1 .scroll{flex:1;border-top:1px solid var(--hair);padding-bottom:calc(20px + env(safe-area-inset-bottom))}
#state.hint-state{padding:30px 40px;text-align:center;color:var(--dim)}
.v1 .offline{margin:0 16px 12px;padding:14px;border:1px solid rgba(255,107,107,.45);background:rgba(255,107,107,.09);border-radius:14px;color:var(--red);font-weight:600}
.v1 h2.sub{display:flex;align-items:center;gap:7px;padding:14px 20px 7px;font:700 11px var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--dim)}
.v1 h2 b{font-weight:500;color:var(--faint)}
.v1 h2.sub.w{color:var(--amber)} .v1 h2.sub.w .d{width:8px;height:8px;border-radius:50%;background:var(--yellow);box-shadow:0 0 8px rgba(255,200,87,.6)}
.v1 h2.sub.w b{color:rgba(255,182,46,.65)}
.v1 h2.sub.un{color:var(--accent)} .v1 h2.sub.un b{color:rgba(110,168,255,.6)}
.v1 h2.rh{display:flex;align-items:center;gap:7px;padding:16px 20px 6px;font:700 11.5px var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--dim);border-top:1px solid var(--hairf)}
.v1 .row{display:grid;grid-template-columns:22px 1fr;gap:12px;padding:12px 20px;border-bottom:1px solid var(--hairf);cursor:pointer}
.v1 .row.small{padding:10px 20px}
.v1 .row.waiting{background:rgba(255,200,87,.055);box-shadow:inset 3px 0 0 var(--amber)}
.v1 .rb{min-width:0}
.v1 .r1{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.v1 .r1 b{font-size:16px;font-weight:620;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.v1 .row.small .r1 b{font-size:15.5px;font-weight:500}
.v1 .row.unread .r1 b,.v1 .row.waiting .r1 b{font-weight:680}
.v1 time{font:11px var(--mono);color:var(--faint);white-space:nowrap;flex:none}
.v1 .r2{display:flex;align-items:center;gap:8px;margin-top:3px;font-size:11.5px;color:var(--dim);min-width:0}
.v1 .r2 .repo{flex:none;color:var(--text);opacity:.75;font:500 11.5px var(--mono)}
.v1 .r2 .br{font-family:var(--mono);color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:0 1 auto}
.v1 .r2 .stl{font-family:var(--mono);color:var(--dim);flex:none}
.v1 .r2 .acct{margin-left:auto}
.v1 .pv{margin-top:6px;font-size:14px;line-height:1.38;color:#c3cad6;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.v1 .pv em{font:700 10.5px var(--mono);font-style:normal;letter-spacing:.06em;text-transform:uppercase;margin-right:6px;color:var(--accent)}
.v1 .row.waiting .pv{color:var(--text)} .v1 .row.waiting .pv em{color:var(--amber)}
/* « T'attend » (#1141): two-line rows — what to do, then workspace · age — and « Rien à faire » on each */
.v1 .wait{display:flex;align-items:center;gap:12px;padding:12px 20px;border-bottom:1px solid var(--hairf);background:rgba(255,200,87,.055);box-shadow:inset 3px 0 0 var(--amber);cursor:pointer}
.v1 .wait-open{flex:1;min-width:0}
.v1 .wait-line{font-size:15px;line-height:1.35;font-weight:600;color:var(--text);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.v1 .wait-sub{display:flex;gap:6px;margin-top:4px;min-width:0;font:12px var(--mono);color:var(--dim)}
.v1 .wait-ws{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.v1 .wait-age{flex:none;font-style:normal} .v1 .wait-age::before{content:'· '} .v1 .wait-age.unsure{color:var(--amber)}
.v1 .wait-err{margin-top:4px;font-size:13px;color:var(--red)}
.v1 .wait-x{flex:none;min-height:44px;padding:0 10px;border:1px solid var(--hair2);border-radius:8px;background:none;color:var(--dim);font:inherit;font-size:13px}
.v1 .wait-more button{width:100%;min-height:44px;padding:0 20px;border:0;border-bottom:1px solid var(--hairf);background:none;color:var(--dim);font:inherit;font-size:13px;text-align:left}
.v1 .acct{font:10.5px/1 var(--mono);padding:3px 6px;border-radius:5px;border:1px solid var(--hair2);color:var(--dim);flex:none}
.v1 .a-perso{color:var(--teal);border-color:rgba(79,209,197,.4);background:rgba(79,209,197,.08)}
.v1 .a-mc{color:var(--violet);border-color:rgba(157,143,255,.42);background:rgba(157,143,255,.09)}
.v1 #list ul{overflow:hidden} /* the swipe's « Archiver » waits beyond the row's right edge: never a sideways scroll */
.v1 .row{position:relative;touch-action:pan-y;transition:transform .2s ease}
.v1 .row.swiped{transform:translateX(-92px)}
.v1 .sw-archive{position:absolute;top:0;bottom:0;left:100%;width:92px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;background:var(--red);color:#1a0505;font-weight:650;font-size:14px}
.v1 .sw-archive:disabled{opacity:.6}
.v1 .sw-n{font:500 11px var(--mono)}
.v1 .sw-err{margin-top:6px;font-size:13px;color:var(--red)}
.v1 li[data-depth]{--d:min(var(--depth),8);--ind:calc(20px + var(--d)*16px)} /* #373: one 16px step per tree level (clamped at 8: a very deep tree keeps its text width) */
.v1 .row.child,.v1 .fold[data-depth]{background-image:repeating-linear-gradient(to right,transparent 0 15px,var(--hair2) 15px 16px);background-repeat:no-repeat;background-position:16px 0;background-size:calc(var(--d)*16px) 100%} /* a hairline at each ancestor's glyph */
.v1 .row.child{padding-left:var(--ind);background-color:rgba(255,255,255,.015)}
.v1 .row.unread .stl{color:var(--accent)}
.v1 .fold{display:flex;align-items:center;gap:10px;padding:8px 20px 8px calc(var(--ind,20px) + 34px);font:12px var(--mono);color:var(--dim);border-bottom:1px solid var(--hairf);cursor:pointer}
.v1 .fold-arrow{width:10px;color:var(--faint)} .v1 .fold-run{color:var(--work)} .v1 .fold-unread{color:var(--accent)}
.v1 .g{width:22px;height:22px;display:grid;place-items:center;margin-top:1px}
.v1 .g::before{content:"";display:block}
.v1 .g-wait::before{width:12px;height:12px;border-radius:50%;background:var(--yellow);box-shadow:0 0 10px rgba(255,200,87,.65)}
.v1 .g-unread::before{width:10px;height:10px;border-radius:50%;border:2px solid var(--accent)}
.v1 .g-run::before{width:12px;height:12px;border-radius:50%;border:2px solid var(--work);border-right-color:transparent}
.v1 .g-idle::before{width:9px;height:9px;border-radius:50%;background:var(--dim);opacity:.55}
.v1 .g-err::before{content:"×";color:var(--red);font-weight:700;font-size:18px;line-height:1}
.v1 .g-stop::before{width:8px;height:8px;border-radius:2px;background:#5b6370}
.v1 .ch{position:sticky;top:env(safe-area-inset-top);z-index:2;display:flex;align-items:center;gap:6px;padding:4px 16px 10px 8px;border-bottom:1px solid var(--hair);min-height:58px;background:var(--surface)}
.v1 .back{color:var(--accent);font-size:30px;line-height:1;padding:0 8px}
.v1 .bk{min-width:19px;height:19px;margin-left:-6px;border-radius:10px;background:var(--amber);color:#1a1100;font:700 11.5px/19px var(--mono);text-align:center}
.v1 .ct{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.v1 .ct b{font-size:17px;font-weight:650;letter-spacing:-.015em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.v1 .cs{display:flex;align-items:center;gap:6px;font:11.5px var(--mono);color:var(--faint);min-width:0}
.v1 .cs>span:not(.acct){white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.v1 .pill{flex:none;font:600 11.5px/1 var(--mono);padding:6px 9px;border-radius:8px;border:1px solid}
.v1 .pill.wait{color:var(--amber);border-color:rgba(255,182,46,.5);background:rgba(255,182,46,.1)}
.v1 .pill.run{color:var(--work);border-color:rgba(240,185,11,.45);background:rgba(240,185,11,.09)}
.v1 .pill.idle{color:var(--dim);border-color:var(--hair2)}
.v1 .conv-state:empty{display:none}
.v1 .stream{flex:1;display:flex;flex-direction:column;gap:14px;padding:14px 20px}
.v1 .conv-more{font:12px var(--mono);color:var(--faint);text-align:center}
.v1 .msg{white-space:pre-wrap;word-break:break-word}
.v1 .msg.u{align-self:flex-end;max-width:84%;background:#272e38;border-radius:18px 18px 5px 18px;padding:10px 14px;font-size:15.5px;line-height:1.42}
.v1 .md{white-space:normal}
.v1 .md>*+*{margin-top:8px}
.v1 .md p{white-space:pre-wrap}
.v1 .md .mdh{font-weight:680;letter-spacing:-.01em;color:var(--text)} .v1 .md .mdh1{font-size:19px} .v1 .md .mdh2{font-size:17.5px} .v1 .md .mdh3,.v1 .md .mdh4{font-size:16px}
.v1 .md ul,.v1 .md ol{margin:0;padding-left:22px} .v1 .md ul{list-style:disc} .v1 .md ol{list-style:decimal} .v1 .md li ul{list-style:circle}
.v1 .md li{white-space:pre-wrap} .v1 .md li+li,.v1 .md li>ul,.v1 .md li>ol{margin-top:4px} .v1 .md li::marker{color:var(--dim)}
.v1 .md>.mdh:not(:first-child){margin-top:16px}
.v1 .md code{font:13px var(--mono);padding:1.5px 5px;border-radius:5px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.07)}
.v1 .md pre{margin:0;padding:10px 12px;border-radius:10px;background:var(--sunken);border:1px solid var(--hair);overflow-x:auto}
.v1 .md pre code{padding:0;border:0;background:none;font-size:12.5px;white-space:pre}
.v1 .md blockquote{margin:0;padding-left:12px;border-left:3px solid var(--hair2);color:var(--dim);white-space:pre-wrap}
.v1 .md a{color:var(--accent)}
.v1 .md hr{border:0;border-top:1px solid var(--hair2)}
.v1 .mdt{overflow-x:auto} .v1 .md table{border-collapse:collapse;font-size:13.5px} .v1 .md th,.v1 .md td{border:1px solid var(--hair2);padding:4px 8px;text-align:left} .v1 .md th{color:var(--dim)}
.v1 .msg.u.waiting{background:none;border:1px dashed #3a4350;color:var(--dim)}
.v1 .msg.a{font-size:16px;line-height:1.55;color:#e6e9ef}
.v1 .msg.a.streaming::after{content:"";display:inline-block;width:8px;height:17px;margin-left:2px;vertical-align:-3px;background:var(--accent);border-radius:1px}
.v1 .tools{display:flex;flex-direction:column;gap:1px;margin:-4px 0}
.v1 .tl{display:flex;align-items:center;gap:8px;min-height:27px;font:12.5px var(--mono);color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.v1 .tl .tg{width:14px;text-align:center;flex:none}
.v1 .tl.ok .tg{color:var(--green)} .v1 .tl.running .tg,.v1 .tl.running{color:var(--work)} .v1 .tl.error,.v1 .tl.error .tg{color:var(--red)}
.v1 .th{width:100%;padding:0;text-align:left;font-family:inherit} .v1 .th .tg,.v1 .th .th-t{color:#b3a1e6} .v1 .th .th-t{flex:none}
.v1 .th .th-x{min-width:0;overflow:hidden;text-overflow:ellipsis}
.v1 .ph{width:100%;padding:0;text-align:left;font-family:inherit} .v1 .ph .tg,.v1 .ph .ph-from{color:var(--accent);flex:none}
.v1 .ph .ph-x{min-width:0;overflow:hidden;text-overflow:ellipsis}
.v1 .peer-b{margin:2px 0 8px 22px;font-size:14px;line-height:1.5;color:var(--dim);white-space:pre-wrap;word-break:break-word}
.v1 .think-b{margin:2px 0 8px 22px;font-size:14px;line-height:1.5;color:var(--dim);word-break:break-word}
.v1 .notice{font:12.5px var(--mono);color:var(--faint)} .v1 .notice.error{color:var(--red)}
.v1 .working{margin:0 20px 8px;font-size:13.5px;color:var(--work);display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.v1 .conv-stop{margin-left:auto;height:34px;padding:0 14px;border-radius:17px;border:1px solid rgba(255,107,107,.5);background:rgba(255,107,107,.1);color:var(--red);font-weight:650;font-size:14px}
.v1 .conv-stop:disabled{opacity:.5}
.v1 .conv-stop-msg{flex-basis:100%;color:var(--red);font-size:13px} .v1 .conv-stop-msg:empty{display:none}
.v1 .msg-rw{align-self:flex-end;margin-top:-10px;padding:4px 2px;font:12px var(--mono);color:var(--faint)}
.v1 .rw-pop{align-self:flex-end;max-width:92%;margin-top:-6px;padding:12px 14px;border-radius:14px;border:1px solid var(--hair2);background:var(--raised);display:flex;flex-direction:column;gap:6px}
.v1 .rw-t{font-size:15px;font-weight:650}
.v1 .rw-b,.v1 .rw-files{font-size:13.5px;line-height:1.4;color:var(--dim)}
.v1 .rw-files{color:var(--text)}
.v1 .rw-err{font-size:13.5px;color:var(--red)}
.v1 .rw-act{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}
.v1 .rw-act button{height:36px;padding:0 14px;border-radius:10px;font-weight:620;font-size:14px}
.v1 .rw-cancel{border:1px solid var(--hair2)}
.v1 .rw-go{background:var(--accent);color:var(--ink)}
.v1 .rw-act button:disabled{opacity:.45}
.v1 .conv-archive{flex:none;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--hair2);color:var(--dim);font-size:13px;font-weight:600}
.v1 .conv-archive:disabled{opacity:.45}
.v1 .conv-ar:empty{display:none}
.v1 .conv-ar{position:fixed;inset:0;z-index:50;display:flex;align-items:flex-end;justify-content:center;padding:0 10px calc(10px + env(safe-area-inset-bottom));background:rgba(0,0,0,.55)}
.v1 .ar-pop{width:100%;max-width:520px;box-sizing:border-box;box-shadow:0 -8px 30px rgba(0,0,0,.45);padding:14px 16px;border-radius:14px;border:1px solid var(--hair2);background:var(--raised);display:flex;flex-direction:column;gap:6px}
.v1 .ar-t{font-size:15px;font-weight:650}
.v1 .ar-b,.v1 .ar-below{font-size:13.5px;line-height:1.4;color:var(--dim)}
.v1 .ar-run{font-size:13.5px;color:var(--amber)}
.v1 .ar-err{font-size:13.5px;color:var(--red)}
.v1 .ar-cancel{border:1px solid var(--hair2)}
.v1 .ar-go{background:var(--red);color:#1a0505}
.v1 .rw-note{margin:0 20px 8px;font-size:13px;color:var(--dim)} .v1 .rw-note:empty{display:none}
.v1 .conv-asks:empty{display:none}
.v1 .conv-asks{padding:0 20px 12px;display:flex;flex-direction:column;gap:12px}
.v1 .ask{border:1px solid rgba(255,182,46,.55);background:rgba(255,200,87,.06);border-radius:16px;padding:14px}
.v1 .ask-h{color:var(--amber);font:700 11px var(--mono);letter-spacing:.07em;text-transform:uppercase}
.v1 .ask-hd{margin-top:10px;font:700 10.5px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--dim)}
.v1 .ask h3{margin:9px 0 12px;font-size:17px;line-height:1.3;font-weight:640;letter-spacing:-.012em;white-space:pre-wrap;word-break:break-word}
.v1 .opt{display:flex;align-items:center;gap:12px;width:100%;margin-bottom:8px;padding:11px 14px 11px 12px;text-align:left;background:var(--raised);border:1px solid var(--hair2);border-radius:12px}
.v1 .opt.picked{border-color:var(--amber);background:rgba(255,182,46,.12)}
.v1 .opt .n{width:26px;height:26px;border-radius:8px;display:grid;place-items:center;background:rgba(255,182,46,.14);color:var(--amber);font:700 13px var(--mono);flex:none}
.v1 .opt.picked .n{background:var(--amber);color:#1a1100}
.v1 .opt .ot{display:flex;flex-direction:column;gap:2px;min-width:0}
.v1 .opt b{font-size:15.5px;font-weight:620;word-break:break-word}
.v1 .opt small{font-size:12.5px;color:var(--dim)}
.v1 .other{display:block;width:100%;height:46px;padding:0 15px;border-radius:23px;border:1px solid var(--hair2);background:var(--sunken);font-size:15px}
.v1 .other::placeholder{color:var(--faint)}
.v1 .btn{margin-top:10px;height:40px;padding:0 18px;border-radius:10px;background:var(--accent);color:var(--ink);font-weight:650;font-size:14.5px}
.v1 .btn:disabled{opacity:.35}
.v1 .ask-status{margin-top:8px;font-size:13px;color:var(--dim)} .v1 .ask-status:empty{display:none}
.v1 .elic{border:1px dashed var(--hair2);background:var(--sunken)}
.v1 .elic-h{color:var(--dim);font:700 11px var(--mono);letter-spacing:.07em;text-transform:uppercase}
.v1 .elic p{margin:9px 0 13px;font-size:16px;line-height:1.4;font-weight:560}
.v1 .desk{display:flex;align-items:center;justify-content:center;height:46px;border-radius:12px;background:rgba(255,182,46,.12);color:var(--amber);font-weight:650;font-size:15px;border:1px solid rgba(255,182,46,.4)}
.v1 .cmp{position:sticky;bottom:0;padding:8px 12px calc(10px + env(safe-area-inset-bottom));border-top:1px solid var(--hair);background:var(--surface)}
.v1 .fld{display:flex;align-items:flex-end;gap:8px;min-height:44px;padding:5px 5px 5px 16px;border-radius:22px;background:var(--raised);border:1px solid var(--hair2)}
.v1 .conv-input{flex:1;min-width:0;resize:none;font-size:16px;line-height:1.35;padding:6px 0;max-height:140px;outline:none}
.v1 .conv-input::placeholder{color:var(--faint)}
.v1 .send{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;background:var(--hair2);color:var(--faint);flex:none;font-weight:700}
.v1 .send.on{background:var(--accent);color:var(--ink)}
.v1 .send:disabled{opacity:.5}
.v1 .ac{display:flex;flex-direction:column;max-height:min(42vh,320px);overflow-y:auto;-webkit-overflow-scrolling:touch;margin:0 0 8px;border-radius:14px;background:var(--raised);border:1px solid var(--hair2)}
.v1 .ac-row{display:flex;flex-direction:column;align-items:flex-start;gap:2px;min-height:44px;padding:9px 14px;text-align:left;border-bottom:1px solid var(--hairf)}
.v1 .ac-row:last-child{border-bottom:0}
.v1 .ac-row:active{background:var(--sunken)}
.v1 .ac-name{font:600 14px/1.3 var(--mono);color:var(--accent)}
.v1 .ac-desc{font-size:13px;line-height:1.3;color:var(--dim);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.v1 .atts{display:flex;gap:8px;overflow-x:auto;padding:0 0 8px}
.v1 .conv-att{position:relative;flex:none;height:64px;min-width:64px;border-radius:12px;overflow:hidden;background:var(--raised);border:1px solid var(--hair2);display:grid;place-items:center}
.v1 .conv-att img{height:64px;width:auto;max-width:128px;object-fit:cover;display:block}
.v1 .att-pdf{font-size:12px;padding:0 30px 0 10px;color:var(--dim);max-width:180px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.v1 .conv-att-x{position:absolute;top:3px;right:3px;width:24px;height:24px;border-radius:50%;background:rgba(0,0,0,.65);color:#fff;font-size:15px;line-height:24px;text-align:center}
.v1 .att{width:32px;height:32px;margin-left:-11px;border-radius:50%;display:grid;place-items:center;flex:none;color:var(--dim);font-size:24px;line-height:1}
.v1 .att:disabled{opacity:.5}
.v1 .msg-atts{font-size:13px;color:var(--dim);margin-top:4px}
/* #421 — bloc HTML: a placeholder while it is written / loading, the frame (transparent, the page's own colours via the document's variables) once it reported a height */
.v1 .bloc{position:relative;margin:10px 0}
.v1 .bloc-wait,.v1 .bloc-pending{display:flex;align-items:center;min-height:56px;padding:12px 14px;border:1px solid var(--hair);border-radius:12px;background:var(--sunken);color:var(--dim);font-size:14px}
.v1 .bloc-pending::before{content:"";flex:none;width:8px;height:8px;margin-right:10px;border-radius:50%;background:var(--work)}
.v1 .bloc-frame{display:block;width:100%;border:0;background:transparent}
.v1 .bloc-wait .bloc-frame{position:absolute;left:0;top:0;height:0;visibility:hidden}
.v1 .pair{padding:4px 20px 24px;display:flex;flex-direction:column;gap:12px}
.v1 .pair p{color:var(--dim);font-size:14px;line-height:1.45;text-align:center}
.v1 .pair-scan{width:100%;height:48px;margin-top:0;border-radius:14px;font-size:16px;font-weight:600}
.v1 .pair-form{display:flex;gap:8px}
.v1 .pair-form input{flex:1;min-width:0;min-height:44px;padding:0 14px;border-radius:12px;background:var(--raised);border:1px solid var(--hair2);font-size:16px;color:var(--text)}
.v1 .pair-form .btn2,.v1 .scan .btn2{min-height:44px;padding:0 16px;border-radius:12px;background:var(--raised);border:1px solid var(--hair2);color:var(--text);font-weight:600}
.v1 .pair-err{color:var(--red);font-size:14px;text-align:center;min-height:1em}
.v1 .scan{position:fixed;inset:0;z-index:50;background:#000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:env(safe-area-inset-top) 16px calc(16px + env(safe-area-inset-bottom))}
.v1 .scan[hidden]{display:none}
.v1 .pair[hidden]{display:none}
.v1 .update{margin:10px 0 2px;padding:9px 12px;border-radius:12px;background:rgba(110,168,255,.10);box-shadow:inset 3px 0 0 var(--accent);color:var(--text);font-size:13.5px;line-height:1.4}
.v1 .update[hidden]{display:none}
.v1 .update{display:flex;align-items:center;gap:10px} .v1 .update span{flex:1}
.v1 .update .upd-go,.v1 .rl .btn2{min-height:36px;padding:0 14px;border-radius:10px;background:var(--raised);border:1px solid var(--hair2);color:var(--text);font-weight:600;flex:none}
.v1 .rl-btn{width:36px;height:36px;margin-left:12px;border-radius:50%;display:grid;place-items:center;background:var(--raised);border:1px solid var(--hair2);color:var(--text);font:400 20px/1 var(--mono);flex:none}
.v1 .rl{margin:10px 0 2px;padding:10px 12px;border-radius:12px;background:var(--raised);box-shadow:inset 3px 0 0 var(--accent);font-size:13.5px;line-height:1.4}
.v1 .rl[data-state="error"],.v1 .rl[data-state="late"],.v1 .rl[data-state="partial"]{box-shadow:inset 3px 0 0 var(--red)}
.v1 .rl[data-state="done"]{box-shadow:inset 3px 0 0 var(--green)}
.v1 .rl-acts{display:flex;gap:8px;justify-content:flex-end;margin-top:8px} .v1 .rl-acts .btn{margin-top:0;height:36px}
.v1 .scan video{width:100%;max-height:70vh;object-fit:cover;border-radius:16px}
.v1 .scan p{color:#ddd;font-size:15px;text-align:center}
.v1 .toast{margin:0 0 8px;padding:10px 13px;border-radius:12px;background:rgba(255,107,107,.12);border:1px solid rgba(255,107,107,.45);color:#f1c9c9;font-size:13.5px;line-height:1.3}
.v1 .toast:empty{display:none}
/* Wide screen (a computer's browser, same PWA): the list is a fixed left column that stays beside the conversation — route() still
   sets #home[hidden], this layer overrides it; the conversation keeps the DOCUMENT scroll (its follow-the-end logic is unchanged). */
.v1 .empty{display:none}
.v1 #list .row.sel{background-color:rgba(110,168,255,.12);box-shadow:inset 3px 0 0 var(--accent)}
.v1 #list .wait.sel{background-color:rgba(110,168,255,.12);box-shadow:inset 3px 0 0 var(--accent)}
@media (hover:hover){.v1 #list .row:hover{background-color:rgba(255,255,255,.04)} .v1 #list .row.sel:hover{background-color:rgba(110,168,255,.16)} .v1 #list .fold:hover{color:var(--text)} .v1 #list .wait:hover{background-color:rgba(255,255,255,.04)}}
@media (min-width:900px){
.v1{--side:clamp(320px,26vw,400px)}
.v1 #home,.v1 #home[hidden]{display:flex!important;position:fixed;z-index:3;top:0;left:0;bottom:0;width:var(--side);min-height:0;overflow-y:auto;border-right:1px solid var(--hair);background:var(--sunken);scrollbar-width:thin;scrollbar-color:var(--hair2) transparent}
.v1 #conv,.v1 #launch,.v1 #empty{margin-left:var(--side)}
.v1 #conv[hidden]+#launch[hidden]+#empty{display:grid;place-items:center;min-height:100vh;color:var(--faint);font-size:15px}
.v1 #conv .back,.v1 #conv .bk{display:none}
.v1 #conv .ch{padding-left:24px;padding-right:24px}
.v1 #conv .stream,.v1 #conv .conv-asks,.v1 #conv .working,.v1 #conv .rw-note,.v1 #conv .cmp>*{width:100%;max-width:900px;margin-left:auto;margin-right:auto}
.v1 #conv .working,.v1 #conv .rw-note{padding-left:20px;padding-right:20px}
.v1 #conv .msg.u{max-width:72%}
.v1 #launch{max-width:820px}
}
`;
