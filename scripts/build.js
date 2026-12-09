/**
 * 生产构建：
 *  - esbuild 打包到 dist/，section.js 作为独立 chunk（manualChunks），
 *    首屏脚本依赖图不含剖面代码，只有动态 import() 时才下载；
 *  - 输出后校验首屏脚本（main 及其静态依赖 chunk）合计 <= 160 KiB。
 */
import { build } from 'esbuild';
import { cp, mkdir, rm, readFile, readdir, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const result = await build({
  entryPoints: [join(root, 'public/js/main.js')],
  bundle: true,
  format: 'esm',
  // splitting + app.js 中的动态 import('./section.js') 会自动把剖面代码切成独立 chunk
  splitting: true,
  minify: true,
  sourcemap: false,
  outdir: join(dist, 'js'),
  entryNames: '[name]',
  chunkNames: 'chunks/[name]-[hash]',
  logLevel: 'info',
});

await cp(join(root, 'public/index.html'), join(dist, 'index.html'));
await cp(join(root, 'public/css'), join(dist, 'css'), { recursive: true });

async function walk(dir) {
  const out = [];
  for (const name of await readdir(dir)) {
    const p = join(dir, name);
    const s = await stat(p);
    if (s.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

const allJs = await walk(join(dist, 'js'));
const sectionJs = allJs.filter((p) => p.includes('section'));
const initialJs = allJs.filter((p) => !p.includes('section'));
const sum = (files) => files.reduce(async (acc, p) => (await acc) + (await stat(p)).size, Promise.resolve(0));

const initialBytes = await sum(initialJs);
const sectionBytes = await sum(sectionJs);
const limit = 160 * 1024;
console.log('\n[build] JS 产物体积：');
for (const p of allJs) {
  console.log(`  ${p.replace(dist + '/', '')}  ${(await stat(p)).size} B`);
}
console.log(`[build] 首屏脚本合计 ${initialBytes} B（上限 ${limit} B / 160 KiB）`);
console.log(`[build] 剖面专属脚本 ${sectionBytes} B（按需加载）`);
if (initialBytes > limit) {
  console.error('[build] 首屏脚本超过 160 KiB，构建失败');
  process.exit(1);
}
if (sectionJs.length === 0) {
  console.error('[build] 未生成独立的 section chunk，按需加载失效');
  process.exit(1);
}
console.log('[build] OK');
