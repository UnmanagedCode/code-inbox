import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { hubFacts, nodeHub, pythonHub } from '../scripts/hubFiles.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// `npm run dev` proxies the API to a backend running standalone.
const backend = process.env.PLUGIN_BACKEND || 'http://127.0.0.1:7480';

const hub = hubFacts();
// The single-file hubs the page offers for download, built with the UI.
const hubFiles = {
  name: 'hub-files',
  apply: 'build' as const,
  async generateBundle(this: { emitFile(file: { type: 'asset'; fileName: string; source: string }): string }) {
    this.emitFile({ type: 'asset', fileName: `assets/${hub.files.node}`, source: await nodeHub() });
    this.emitFile({ type: 'asset', fileName: `assets/${hub.files.python}`, source: pythonHub() });
  },
};

export default defineConfig({
  root: here,
  base: './',
  plugins: [react(), hubFiles],
  define: { __HUB__: JSON.stringify(hub) },
  build: { outDir: path.join(here, 'dist'), emptyOutDir: true },
  server: { proxy: { '/api': { target: backend } } },
});
