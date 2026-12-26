// E2E gate for the queue tray, driven over CDP against a REAL built Orchestra.
//
// WHY BOTH THIS AND queue-tray-render-smoke.mjs: the smoke test renders the
// component in isolation and is structurally blind to two bugs that shipped
// here and were caught only by driving the real DOM:
//   1. MessageBubble is React.memo'd behind an ALLOWLIST comparator that did
//      not include `queued`, so the store cleared and the DOM stayed stale.
//   2. The queued-bubble CSS lived in agent-view-theme.css, which ties on
//      specificity with agent-view-flat.css and LOSES on load order — the
//      attribute applied and the bubble painted identically to a sent one.
// Both are invisible to unit tests and to isolated rendering. Hence this file.
//
// Prereqs: `npx vite build`, then launch with ORCHESTRA_DEBUG_PORT=9418 on a
// headless compositor (see the `verify` skill). Then: node scripts/verify-queue-tray.mjs
import WebSocket from 'ws';
import fs from 'node:fs';
import crypto from 'node:crypto';

// Overridable so this is not welded to one agent's worktree/port.
const PORT = Number(process.env.ORCHESTRA_DEBUG_PORT || 9418);
const OUT = process.env.QTRAY_OUT || '/tmp/qtray-verify';
const MATCH = process.env.QTRAY_URL_MATCH || 'dist/index.html';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = list.find(t=>t.type==='page'&&t.url.includes(MATCH));
if (!page) throw new Error(`no page target matching ${MATCH} on port ${PORT}`);
// Driving the packaged build instead of this worktree silently verifies the
// WRONG code — refuse rather than report a confident pass.
if (page.url.includes('app.asar')) throw new Error('CDP target is the PACKAGED app (app.asar) — build and launch this worktree instead');
fs.mkdirSync(OUT, { recursive: true });
const ws=new WebSocket(page.webSocketDebuggerUrl,{maxPayload:2e8});
await new Promise(r=>ws.on('open',r));
let id=0;const pend=new Map();
ws.on('message',d=>{const m=JSON.parse(d);if(m.id&&pend.has(m.id)){const{res,rej}=pend.get(m.id);pend.delete(m.id);m.error?rej(new Error(JSON.stringify(m.error))):res(m.result);}});
const send=(m,p={})=>new Promise((res,rej)=>{const i=++id;pend.set(i,{res,rej});ws.send(JSON.stringify({id:i,method:m,params:p}));});
await send('Page.enable');await send('Runtime.enable');
const ev=async e=>{const r=await send('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(JSON.stringify(r.exceptionDetails).slice(0,500));return r.result.value;};
const hashes=new Map();
const shot=async n=>{const{data}=await Promise.race([send('Page.captureScreenshot',{format:'png'}),new Promise((_,j)=>setTimeout(()=>j(new Error('hung')),15000))]);
 const b=Buffer.from(data,'base64');const h=crypto.createHash('sha256').update(b).digest('hex').slice(0,12);
 if(hashes.has(h))console.log(`  !! DUPLICATE FRAME ${n} == ${hashes.get(h)}`);hashes.set(h,n);
 fs.writeFileSync(`${OUT}/shot-${n}.png`,b);return h;};
let fails=0;const check=(l,c,d='')=>{console.log(`  ${c?'ok  ':'FAIL'} ${l}${c?'':' — '+d}`);if(!c)fails++;};
await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:2,y:2});

const W='paint-ws-'+Date.now();
// Seed a scratch workspace (no git needed) + select it + structured view.
await ev(`(() => {
  window.__orchestraSetState({
    workspaces: [{
      id: ${JSON.stringify(W)}, name: 'Queue tray paint probe', kind: 'scratch',
      repoPath: '', baseBranch: '', branch: 'probe',
      worktreePath: '/tmp', status: 'running', createdAt: Date.now(),
    }],
    activeId: ${JSON.stringify(W)},
    view: 'structured',
  });
})()`);
await new Promise(r=>setTimeout(r,600));
check('the structured view mounted', await ev(`!!document.querySelector('.av-view')`));

// Now inject the running turn + the waiting messages through the real fold.
await ev(`(() => {
  let seq=0; const at=Date.now(); const W=${JSON.stringify(W)};
  const mk=b=>({...b,seq:seq++,at});
  window.__injectAgentEvent(W, mk({type:'user-message',text:'Refactor the queue banner to use the new tokens.'}));
  window.__injectAgentEvent(W, mk({type:'queue-update',queued:[
    {id:'q1',text:'Also update the codebase map doc.',typedByUser:true},
    {id:'q2',text:'And check the light theme still works.',typedByUser:true},
    {id:'q3',text:'Then run the typecheck.',typedByUser:true},
  ]}));
})()`);
await new Promise(r=>setTimeout(r,700));

console.log('\nPaint — the tray is on screen:');
const geo = await ev(`(() => {
  const t=document.querySelector('.av-queue');
  if(!t) return {present:false};
  const r=t.getBoundingClientRect();
  const cs=getComputedStyle(t);
  const rows=[...document.querySelectorAll('.av-queue-row')];
  const comp=document.querySelector('.av-composer-field');
  const cr=comp?comp.getBoundingClientRect():null;
  return {present:true,x:r.x,y:r.y,w:r.width,h:r.height,
    opacity:cs.opacity,display:cs.display,visibility:cs.visibility,
    rows:rows.length,
    inViewport:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,
    aboveComposer: cr? r.bottom<=cr.top+1 : null,
    headText:(document.querySelector('.av-queue-head')||{}).textContent,
    bubbles:document.querySelectorAll('.av-message-user').length,
  };
})()`);
check('the tray element exists', geo.present, JSON.stringify(geo));
if(geo.present){
  check('it has real size (painted, not collapsed)', geo.w>200&&geo.h>40, `${geo.w}x${geo.h}`);
  check('it is fully inside the viewport', geo.inViewport===true, JSON.stringify({x:geo.x,y:geo.y,w:geo.w,h:geo.h}));
  check('it is not transparent/hidden', geo.opacity==='1'&&geo.visibility==='visible'&&geo.display!=='none', JSON.stringify(geo));
  check('it renders one row per waiting message', geo.rows===3, String(geo.rows));
  check('it sits ABOVE the composer input', geo.aboveComposer===true, String(geo.aboveComposer));
  check('the header says how many wait', /3 waiting/.test(geo.headText||''), JSON.stringify(geo.headText));
  check('waiting messages are not in the transcript', geo.bubbles===1, String(geo.bubbles));
}

const h1 = await shot('tray-3-waiting');

// Drain → tray disappears.
console.log('\nDrain removes the tray entirely:');
await ev(`window.__injectAgentEvent(${JSON.stringify(W)},{type:'queue-update',seq:900,at:Date.now(),queued:[]})`);
await new Promise(r=>setTimeout(r,600));
const gone = await ev(`({tray:!!document.querySelector('.av-queue')})`);
check('the tray is gone', gone.tray===false, JSON.stringify(gone));
const h3 = await shot('tray-drained-empty');
check('the drain repainted (frames differ)', h1!==h3, `${h1} vs ${h3}`);

console.log(`\n${fails===0?'PASS':fails+' FAILURE(S)'} — shots in ${OUT}`);
ws.close();process.exit(fails?1:0);
