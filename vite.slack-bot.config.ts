import { defineConfig } from 'vite';
import path from 'node:path';

// Standalone build for the Slack process (src/slack-bot/index.ts, #813, ADR 0015) — the Accès mobile server's shape
// (vite.acces-mobile.config.ts): a plain Node program bundled to one CJS file, copied to $ORCHESTRA_HOME/bin/ at startup by
// src/main/slack-host.ts and run with ELECTRON_RUN_AS_NODE. `ws` is bundled (no node_modules next to it at runtime).
export default defineConfig({
  build: {
    outDir: 'dist-electron',
    emptyOutDir: false,
    target: 'node18',
    minify: false,
    lib: {
      entry: path.resolve(__dirname, 'src/slack-bot/index.ts'),
      formats: ['cjs'],
      fileName: () => 'slack-bot.js',
    },
    rollupOptions: {
      // Node built-ins stay external; ws's optional native speedups are `require`d in a try/catch — leave them out of the bundle.
      external: [/^node:/, 'fs', 'http', 'https', 'net', 'tls', 'crypto', 'path', 'process', 'buffer', 'events', 'stream', 'url', 'zlib', 'os', 'util', 'string_decoder', 'bufferutil', 'utf-8-validate'],
      output: { banner: '#!/usr/bin/env node' },
    },
  },
  resolve: { conditions: ['node'] },
});
