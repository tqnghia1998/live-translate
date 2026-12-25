import { randomBytes } from 'node:crypto';
import fs from 'node:fs';

const file = new URL('../extensions/youtube-player/local.json', import.meta.url);
try {
  fs.writeFileSync(file, JSON.stringify({ key: randomBytes(32).toString('hex') }), {
    mode: 0o600,
    flag: 'wx',
  });
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
}
fs.chmodSync(file, 0o600);
