import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// SITE_BASE hosts the site under a custom sub-path, e.g. SITE_BASE=/devtools/live-translate-app.
// Unset, the site builds for GitHub Pages at /live-translate.
const customBase = process.env.SITE_BASE?.trim();
const base = (customBase ?? '/live-translate').replace(/\/+$/, '');

// Astro prefixes its own assets and Starlight's links with `base`, but not
// hand-written root-relative links in Markdown (`/docs/...`). Prefix those
// in the built HTML so every page works under any configured sub-path.
function prefixRootLinks() {
  async function* htmlFiles(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) yield* htmlFiles(file);
      else if (entry.name.endsWith('.html')) yield file;
    }
  }
  return {
    name: 'prefix-root-links',
    hooks: {
      'astro:build:done': async ({ dir }) => {
        if (!base) return;
        for await (const file of htmlFiles(fileURLToPath(dir))) {
          const html = await readFile(file, 'utf8');
          const next = html.replace(/(\s(?:href|src|poster)=")(\/(?!\/)[^"]*)"/g, (match, attr, url) =>
            url === base || url.startsWith(`${base}/`) ? match : `${attr}${base}${url}"`,
          );
          if (next !== html) await writeFile(file, next);
        }
      },
    },
  };
}

export default defineConfig({
  ...(customBase ? {} : { site: 'https://tqnghia1998.github.io' }),
  base: base || '/',
  trailingSlash: 'always',
  integrations: [
    starlight({
      title: 'Live Translator',
      description:
        'Universal per-app real-time audio & video translator with 60 fps auto lip-sync, on-device AI vocal removal, multi-speaker voices, and shared rooms.',
      logo: {
        src: './src/assets/icon.png',
        alt: 'Live Translator',
      },
      favicon: '/icon.png',
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/tqnghia1998/live-translate',
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/tqnghia1998/live-translate/edit/master/website/',
      },
      customCss: [
        '@fontsource-variable/schibsted-grotesk',
        '@fontsource-variable/jetbrains-mono',
        './src/styles/starlight-theme.css',
      ],
      sidebar: [
        {
          label: 'Overview',
          items: [{ label: 'Introduction', slug: 'docs' }],
        },
        {
          label: 'Getting Started',
          items: [
            { label: 'Quick Start', slug: 'docs/getting-started/quick-start' },
            { label: 'OS Permissions & Audio', slug: 'docs/getting-started/os-permissions' },
            { label: 'Chrome, Edge & Zoom', slug: 'docs/getting-started/browser-extension' },
          ],
        },
        {
          label: 'Core Features',
          items: [
            { label: 'Lip-Sync & View Modes', slug: 'docs/features/lip-sync-and-modes' },
            { label: 'AI Vocal Removal (BGM)', slug: 'docs/features/ai-vocal-removal' },
            { label: 'Multi-Speaker & Glossary', slug: 'docs/features/multi-speaker-and-glossary' },
            { label: 'Shared Audio Rooms', slug: 'docs/features/shared-rooms' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Configuration & Usage', slug: 'docs/reference/configuration' },
            { label: 'Keyboard Shortcuts', slug: 'docs/reference/shortcuts' },
            { label: 'Architecture', slug: 'docs/reference/architecture' },
            { label: 'Troubleshooting', slug: 'docs/reference/troubleshooting' },
          ],
        },
      ],
    }),
    prefixRootLinks(),
  ],
});
