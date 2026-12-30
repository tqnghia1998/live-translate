import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const UI_DIR = path.resolve(__dirname, '..', 'src', 'ui');
const COMPONENTS_DIR = path.join(UI_DIR, 'components');

function readUiTsxFiles(): Array<{ name: string; content: string }> {
  const files: Array<{ name: string; content: string }> = [];
  for (const dir of [UI_DIR, COMPONENTS_DIR]) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      if (entry.endsWith('.tsx')) {
        files.push({
          name: path.relative(UI_DIR, path.join(dir, entry)),
          content: fs.readFileSync(path.join(dir, entry), 'utf8'),
        });
      }
    }
  }
  return files;
}

describe('Live Translator Design System Contract', () => {
  it('locks the root Radix Themes dark slate + teal configuration in App.tsx', () => {
    const appSource = fs.readFileSync(path.join(UI_DIR, 'App.tsx'), 'utf8');
    expect(appSource).toContain("from '@radix-ui/themes'");
    expect(appSource).toContain('appearance="dark"');
    expect(appSource).toContain('accentColor="teal"');
    expect(appSource).toContain('grayColor="slate"');
    expect(appSource).toContain('radius="large"');
    expect(appSource).toContain('panelBackground="solid"');
  });

  it('imports @radix-ui/themes/styles.css in the renderer entry point', () => {
    const mainSource = fs.readFileSync(path.join(UI_DIR, 'main.tsx'), 'utf8');
    expect(mainSource).toContain("import '@radix-ui/themes/styles.css'");
  });

  it('never uses native browser confirm/alert/prompt dialogs in UI components', () => {
    const forbidden = /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/;
    for (const file of readUiTsxFiles()) {
      expect(file.content, `${file.name} should use Radix AlertDialog/Dialog`).not.toMatch(
        forbidden
      );
    }
  });

  it('never hardcodes hex colors in React UI components', () => {
    const hexColor = /#[0-9a-fA-F]{3,8}\b/;
    for (const file of readUiTsxFiles()) {
      expect(file.content, `${file.name} should use Radix theme tokens instead of raw hex`).not.toMatch(
        hexColor
      );
    }
  });

  it('never styles the bare .radix-themes class (it is also applied to every portal: tooltips, menus, dialogs)', () => {
    const css = fs.readFileSync(path.join(UI_DIR, 'app.css'), 'utf8');
    const selectors = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+(?=\{)/g) ?? [];
    for (const selector of selectors) {
      expect(selector).not.toMatch(/(^|[\s,])\.radix-themes(?![\w-])/);
    }
  });

  it('never uses legacy custom button/card/modal/popover CSS classes', () => {
    const css = fs.readFileSync(path.join(UI_DIR, 'app.css'), 'utf8');
    for (const legacy of ['.primary-btn', '.ghost-btn', '.popover', '.rooms-dialog', '.toggle-track']) {
      expect(css).not.toContain(legacy);
    }
  });

  it('wraps the root app in ErrorBoundary and confirms destructive usage reset via AlertDialog', () => {
    const appSource = fs.readFileSync(path.join(UI_DIR, 'App.tsx'), 'utf8');
    const settingsSource = fs.readFileSync(path.join(COMPONENTS_DIR, 'SettingsDialog.tsx'), 'utf8');
    expect(appSource).toContain('<ErrorBoundary>');
    expect(settingsSource).toContain('AlertDialog.Root');
    expect(settingsSource).toContain('confirmResetUsage');
  });

  it('keeps toast error messages selectable, wrapped, and copyable', () => {
    const appSource = fs.readFileSync(path.join(UI_DIR, 'App.tsx'), 'utf8');
    const css = fs.readFileSync(path.join(UI_DIR, 'app.css'), 'utf8');
    expect(appSource).toContain('className="toast-callout"');
    expect(appSource).toContain('className="toast-text"');
    expect(appSource).toContain('handleCopyToast');
    expect(css).toMatch(/\.toast-text\s*\{[^}]*user-select:\s*text/);
    expect(css).toMatch(/\.toast-text\s*\{[^}]*overflow-wrap:\s*anywhere/);
  });
});
