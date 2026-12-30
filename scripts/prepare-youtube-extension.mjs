import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workspaceExtDir = fileURLToPath(
  new URL('../extensions/youtube-player', import.meta.url)
);
const workspaceKeyFile = path.join(workspaceExtDir, 'local.json');

function getUserDataDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'universal-live-translator');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || os.homedir(), 'universal-live-translator');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'universal-live-translator');
}

const canonicalExtDir = path.join(getUserDataDir(), 'extensions', 'youtube-player');
const canonicalKeyFile = path.join(canonicalExtDir, 'local.json');

function syncExtensionAssets(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'local.json') continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      syncExtensionAssets(srcPath, dstPath);
    } else {
      const srcBytes = fs.readFileSync(srcPath);
      let same = false;
      try {
        same = fs.readFileSync(dstPath).equals(srcBytes);
      } catch {
        same = false;
      }
      if (!same) {
        fs.writeFileSync(dstPath, srcBytes);
      }
    }
  }
}

function readValidKey(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (typeof parsed?.key === 'string' && /^[0-9a-f]{64}$/.test(parsed.key)) {
      return parsed.key;
    }
  } catch {
    // Missing or invalid
  }
  return null;
}

function writeKeyFile(filePath, key) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ key }), { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
}

// Keep one canonical per-machine key shared across dev worktrees and packaged builds
// so reloading between branches/builds never invalidates the installed browser extension.
const existingKey = readValidKey(canonicalKeyFile) || readValidKey(workspaceKeyFile);
const key = existingKey || randomBytes(32).toString('hex');

if (readValidKey(canonicalKeyFile) !== key) {
  try {
    writeKeyFile(canonicalKeyFile, key);
  } catch {
    // Non-fatal in restricted CI sandboxes
  }
}
try {
  syncExtensionAssets(workspaceExtDir, canonicalExtDir);
} catch {
  // Non-fatal in restricted CI sandboxes
}
if (readValidKey(workspaceKeyFile) !== key) {
  writeKeyFile(workspaceKeyFile, key);
}
