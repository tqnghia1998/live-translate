import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const outDir = path.join(root, 'dist', 'share-bundle');

async function main() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, 'public'), { recursive: true });

  await build({
    entryPoints: [path.join(root, 'src', 'share', 'serve.ts')],
    outfile: path.join(outDir, 'server.mjs'),
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: [
        "import { createRequire as __ltCreateRequire } from 'node:module';",
        "import { fileURLToPath as __ltFileURLToPath } from 'node:url';",
        "import __ltPath from 'node:path';",
        'const require = __ltCreateRequire(import.meta.url);',
        'const __filename = __ltFileURLToPath(import.meta.url);',
        'const __dirname = __ltPath.dirname(__filename);',
      ].join(' '),
    },
    logLevel: 'warning',
  });

  await cp(path.join(root, 'src', 'share', 'public'), path.join(outDir, 'public'), {
    recursive: true,
  });

  console.log(`[build-share] Bundled standalone sharing server to ${path.relative(root, outDir)}`);
}

main().catch((err) => {
  console.error('[build-share] Failed:', err);
  process.exit(1);
});
