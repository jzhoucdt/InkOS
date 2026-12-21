import { describe, expect, it } from 'vitest';
import appSource from '../../App.tsx?raw';
import workspaceStyles from '../../workspace.css?raw';

describe('workspace activity status', () => {
  it('omits the hydration badge pill while keeping folder/pptx activity pills in the bottom-center safe area', () => {
    expect(appSource).not.toMatch(/hydrationBadge|ink-hydration-pill|流式载入墨迹|内存保护已开启|墨迹已就绪|正在加载笔记|笔记已就绪/);
    expect(appSource).toContain('hydrateWorkspace(docId)');
    expect(workspaceStyles).not.toMatch(/ink-hydration-pill|ink-hydration-ready/);
    expect(workspaceStyles).toMatch(/\.ink-workspace-activity\s*\{[^}]*bottom:\s*calc\(64px \+ env\(safe-area-inset-bottom\)\)[^}]*left:\s*50%[^}]*transform:\s*translateX\(-50%\)/s);
  });
});
