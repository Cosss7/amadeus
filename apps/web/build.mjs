/** 前端构建入口。 */

import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

// Windows 上的工作区可能带 DSH 沙箱加的低完整性标签：工作区里的原生可执行文件
// （esbuild）会以低完整性运行，删除系统 %TEMP% 里的临时文件会被拒绝。构建临时目录
// 放进仓库，让临时文件与工作区共享同一标签。
if (process.platform === 'win32') {
  const temp = fileURLToPath(new URL('../../.build/tmp/', import.meta.url));
  mkdirSync(temp, { recursive: true });
  process.env.TMP = temp;
  process.env.TEMP = temp;
}

const { build } = await import('vite');
const { default: react } = await import('@vitejs/plugin-react');

await build({
  root,
  configFile: false,
  plugins: [react()],
  logLevel: 'warn',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 800,
  },
});
