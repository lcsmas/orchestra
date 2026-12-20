// PROTOTYPE — throwaway. Serves src/renderer/prototype-transcript/ in a plain browser (no Electron).
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer/prototype-transcript'),
  resolve: { alias: { '@shared': path.resolve(__dirname, 'src/shared') } },
  plugins: [react()],
  server: { port: Number(process.env.PORT) || 5199, strictPort: true, fs: { allow: [__dirname] } },
});
