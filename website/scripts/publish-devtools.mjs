// Builds the Live Translator website for Devtools and copies it into a Devtools checkout.
//
//   npm --prefix website run publish:devtools -- /path/to/devtools
//   DEVTOOLS_DIR=/path/to/devtools npm --prefix website run publish:devtools
//
// The site is built for SITE_BASE (default /devtools/live-translate-app) and
// written to <devtools>/sites/live-translate-app/, replacing what was there.
// Commit and deploy Devtools afterwards.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const website = fileURLToPath(new URL('../', import.meta.url));
const devtools = process.argv[2] ?? process.env.DEVTOOLS_DIR;
if (!devtools) {
  console.error('Pass the Devtools checkout: npm --prefix website run publish:devtools -- /path/to/devtools');
  process.exit(1);
}
const devtoolsRoot = path.resolve(devtools);
if (!existsSync(path.join(devtoolsRoot, 'shell/server.js'))) {
  console.error(`${devtoolsRoot} is not a Devtools checkout (shell/server.js is missing).`);
  process.exit(1);
}
const basePath = (process.env.SITE_BASE ?? '/devtools/live-translate-app').replace(/\/+$/, '');

const staging = await mkdtemp(path.join(tmpdir(), 'live-translate-site-'));
const output = path.join(staging, 'site');
const build = spawnSync('npx', ['astro', 'build', '--outDir', output], {
  cwd: website,
  stdio: 'inherit',
  env: { ...process.env, SITE_BASE: basePath },
});
if (build.status !== 0) {
  await rm(staging, { recursive: true, force: true });
  process.exit(build.status ?? 1);
}

const { version } = JSON.parse(await readFile(path.join(website, '../package.json'), 'utf8'));
await writeFile(path.join(output, 'site.json'), `${JSON.stringify({ basePath, appVersion: version }, null, 2)}\n`);

const target = path.join(devtoolsRoot, 'sites/live-translate-app');
const previous = `${target}.previous`;
await rm(previous, { recursive: true, force: true });
if (existsSync(target)) await rename(target, previous);
try {
  await cp(output, target, { recursive: true });
  await rm(previous, { recursive: true, force: true });
} catch (error) {
  if (existsSync(previous) && !existsSync(target)) {
    await rename(previous, target);
  }
  throw error;
} finally {
  await rm(staging, { recursive: true, force: true });
}
console.log(`Published the Live Translator site for ${basePath}/ to ${target}`);
