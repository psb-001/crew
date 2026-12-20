import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sharedExternal = ['electron', 'node:sqlite'];

await fs.mkdir(path.join(root, 'dist', 'desktop'), { recursive: true });
await fs.mkdir(path.join(root, 'dist', 'service'), { recursive: true });
await fs.mkdir(path.join(root, 'dist', 'host'), { recursive: true });
await fs.mkdir(path.join(root, 'dist', 'shared'), { recursive: true });

await Promise.all([
  build({
    entryPoints: [path.join(root, 'src/desktop/main.ts')],
    outfile: path.join(root, 'dist/desktop/main.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: sharedExternal,
    sourcemap: true,
  }),
  build({
    entryPoints: [path.join(root, 'src/desktop/preload.ts')],
    outfile: path.join(root, 'dist/desktop/preload.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    sourcemap: true,
  }),
  build({
    entryPoints: [path.join(root, 'src/service/index.ts')],
    outfile: path.join(root, 'dist/service/index.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:sqlite', 'ws'],
    sourcemap: true,
  }),
  build({
    entryPoints: [path.join(root, 'src/service/standalone.ts')],
    outfile: path.join(root, 'dist/service/standalone.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:sqlite', 'ws'],
    sourcemap: true,
  }),
  build({
    entryPoints: [path.join(root, 'src/host/index.ts')],
    outfile: path.join(root, 'dist/host/index.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:sqlite', 'ws'],
    sourcemap: true,
  }),
  build({
    entryPoints: [path.join(root, 'src/shared/index.ts')],
    outfile: path.join(root, 'dist/shared/index.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
  }),
  build({
    entryPoints: [path.join(root, 'src/desktop/services.ts')],
    outfile: path.join(root, 'dist/desktop/services.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['electron', 'node:sqlite'],
    sourcemap: true,
  }),
]);

// Mark standalone server CLI executable on POSIX systems
try {
  await fs.chmod(path.join(root, 'dist/service/standalone.mjs'), 0o755);
} catch {
  // Ignore on filesystems that do not support POSIX chmod
}

// Copy Python PTY bridge alongside compiled desktop code
const ptySrc = path.join(root, 'src/desktop/pty-bridge.py');
try {
  await fs.copyFile(ptySrc, path.join(root, 'dist/desktop/pty-bridge.py'));
} catch {
  // May not exist until worker 3 creates it
}

console.log('Node bundles built cleanly.');
