import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Stage Tauri v2 updater artifacts (`updater.json`, `.app.tar.gz`, `.sig`, and optional npm `package.json`).
 *
 * Usage:
 *   node scripts/stage-updater.mjs \
 *     --tarball release/Live-Translator-1.2.0-mac-arm64.app.tar.gz \
 *     --base-url https://example.com/downloads/v1.2.0 \
 *     --out-dir updater-dist \
 *     [--sig <path>] \
 *     [--version <semver>] \
 *     [--platform darwin-aarch64] \
 *     [--notes "Release notes..."] \
 *     [--npm-package @scope/pkg --npm-registry https://registry.example.com/]
 */

export function buildUpdaterManifest({
  version,
  tarballName,
  signature,
  baseUrl,
  platform = 'darwin-aarch64',
  notes,
  pubDate = new Date().toISOString(),
}) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanSig = signature.trim();
  if (!version) throw new Error('version is required');
  if (!tarballName) throw new Error('tarballName is required');
  if (!cleanSig) throw new Error('signature is empty');
  if (!cleanBase) throw new Error('baseUrl is required');

  return {
    version,
    notes: notes && notes.trim() ? notes.trim() : `Live Translator ${version}`,
    pub_date: pubDate,
    platforms: {
      [platform]: {
        signature: cleanSig,
        url: `${cleanBase}/${encodeURIComponent(tarballName)}`,
      },
    },
  };
}

export function buildUpdaterNpmPackage({
  packageName,
  version,
  tarballName,
  registryUrl,
  platform = 'darwin-aarch64',
}) {
  const isPrerelease = version.includes('-');
  const distTag = isPrerelease ? 'beta' : 'latest';
  return {
    name: packageName,
    version,
    private: false,
    description: `Signed Tauri v2 updater feed for Live Translator (${platform})`,
    publishConfig: {
      registry: registryUrl,
      tag: distTag,
    },
    files: ['updater.json', tarballName, `${tarballName}.sig`],
  };
}

export function stageUpdaterArtifacts({
  tarballPath,
  sigPath = `${tarballPath}.sig`,
  baseUrl,
  outDir,
  version,
  platform = 'darwin-aarch64',
  notes,
  npmPackage,
  npmRegistry,
  pubDate,
}) {
  if (!fs.existsSync(tarballPath)) {
    throw new Error(`Updater tarball not found: ${tarballPath}`);
  }
  if (!fs.existsSync(sigPath)) {
    throw new Error(`Updater signature not found: ${sigPath}`);
  }

  const tarballName = path.basename(tarballPath);
  const signature = fs.readFileSync(sigPath, 'utf8').trim();
  const manifest = buildUpdaterManifest({
    version,
    tarballName,
    signature,
    baseUrl,
    platform,
    notes,
    pubDate,
  });

  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(tarballPath, path.join(outDir, tarballName));
  fs.copyFileSync(sigPath, path.join(outDir, `${tarballName}.sig`));
  fs.writeFileSync(
    path.join(outDir, 'updater.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );

  let feedPkg = null;
  if (npmPackage) {
    if (!npmRegistry) {
      throw new Error('--npm-registry is required when --npm-package is provided');
    }
    feedPkg = buildUpdaterNpmPackage({
      packageName: npmPackage,
      version,
      tarballName,
      registryUrl: npmRegistry,
      platform,
    });
    fs.writeFileSync(
      path.join(outDir, 'package.json'),
      `${JSON.stringify(feedPkg, null, 2)}\n`,
      'utf8'
    );
  }

  return { manifest, feedPkg, tarballName };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) {
      opts[key] = 'true';
    } else {
      opts[key] = val;
      i++;
    }
  }
  return opts;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const opts = parseArgs(process.argv.slice(2));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  const tarballPath = opts.tarball ? path.resolve(opts.tarball) : '';
  const sigPath = opts.sig ? path.resolve(opts.sig) : `${tarballPath}.sig`;
  const baseUrl = opts['base-url'] || '';
  const outDir = opts['out-dir'] ? path.resolve(opts['out-dir']) : path.join(root, 'updater-dist');
  const version = opts.version || pkg.version;
  const platform = opts.platform || 'darwin-aarch64';
  const notes = opts.notes;
  const npmPackage = opts['npm-package'];
  const npmRegistry = opts['npm-registry'];

  const result = stageUpdaterArtifacts({
    tarballPath,
    sigPath,
    baseUrl,
    outDir,
    version,
    platform,
    notes,
    npmPackage,
    npmRegistry,
  });

  console.log(
    `[stage-updater] Staged v${version} (${result.tarballName}) -> ${path.relative(root, outDir)}`
  );
}
