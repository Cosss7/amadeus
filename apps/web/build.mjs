/** 前端构建入口。 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const [outDir] = process.argv.slice(2);
if (!outDir || !path.isAbsolute(outDir)) {
  throw new Error('Web build requires an absolute staging directory');
}

const { build } = await import('vite');
const { default: react } = await import('@vitejs/plugin-react');

await build({
  root,
  configFile: false,
  plugins: [react()],
  logLevel: 'warn',
  build: {
    outDir,
    emptyOutDir: false,
    sourcemap: false,
    chunkSizeWarningLimit: 800,
  },
});
