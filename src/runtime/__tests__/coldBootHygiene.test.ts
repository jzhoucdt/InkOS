import { describe, expect, it } from 'vitest';
import indexHtml from '../../../index.html?raw';
import updaterSource from '../../../src-tauri/src/updater.rs?raw';

describe('open-source core cold-boot hygiene', () => {
  it('contains no remote font hosts or personal domains in frontend or updater source', () => {
    const frontendSource = Object.entries(import.meta.glob('/src/**/*.{ts,tsx,css}', {
      eager: true,
      query: '?raw',
      import: 'default',
    })).map(([, source]) => source).join('\n');
    const frontendContent = `${indexHtml}\n${frontendSource}`;
    const blockedValues = [
      'fonts.' + 'googleapis.com',
      'fonts.' + 'gstatic.com',
      'jzhou.' + 'zj.cn',
    ];

    for (const value of blockedValues) expect(frontendContent).not.toContain(value);
    expect(updaterSource).toContain('"dl.jzhou.' + 'zj.cn" => url.path().starts_with("/inkos/")');
  });
});
