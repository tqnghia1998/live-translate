import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://tqnghia1998.github.io',
  base: '/live-translate',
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
  ],
});
