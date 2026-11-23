import { copyFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resources = path.join(root, 'apps/desktop/src-tauri/resources');
await mkdir(resources, { recursive: true });
await build({
  entryPoints: [path.join(root, 'backend/src/index.ts')],
  outfile: path.join(resources, 'backend.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['ws', 'sql.js'],
  sourcemap: false,
});
await copyFile(process.execPath, path.join(resources, 'node.exe'));
await copyFile(path.join(root, 'node_modules/sql.js/dist/sql-wasm.wasm'), path.join(resources, 'sql-wasm.wasm'));
await cp(path.join(root, 'node_modules/ws'), path.join(resources, 'node_modules/ws'), { recursive: true });
await cp(path.join(root, 'node_modules/sql.js'), path.join(resources, 'node_modules/sql.js'), { recursive: true });
console.log('Bundled DualForge backend, Node runtime, and SQL.js WebAssembly runtime.');
