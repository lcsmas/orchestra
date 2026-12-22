// PROTOTYPE — renderer only, no Electron: `pnpm proto:reasoning`
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';
const here = import.meta.dirname, root = path.resolve(here, '../../../../..');
export default defineConfig({
  root, cacheDir: path.join(root, 'node_modules/.vite-proto'),
  resolve: { alias: { '@shared': path.join(root, 'src/shared') } },
  server: { port: 5292, strictPort: true, host: '127.0.0.1' },
  plugins: [react(), { name: 'proto-stub', transformIndexHtml: { order: 'pre', handler: (h) => h.replace('</head>', () => `<style>.slack-bot-strip,.ws-item .ws-login,.ws-item .ws-account-menu,.memory-banner,.av-permission-backdrop:has(.av-bloc-nav-confirm){display:none!important}</style><script>${`window.__TURN=${fs.readFileSync(path.join(here, 'turn.json'), 'utf8').replaceAll('<', '\\u003c')};` + fs.readFileSync(path.join(here, 'stub.js'), 'utf8')}</script></head>`) } }],
});
