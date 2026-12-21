// @vitest-environment node
import { describe, expect, it } from 'vitest';
import tokensSource from '../tokens.css?raw';
import opticsSource from '../../ui/glass/glassOptics.css?raw';
import studyWorkspaceSource from '../../components/studyWorkspace.css?raw';
import markdownNoteLayerSource from '../../components/markdownNoteLayer.css?raw';
import spatialLinkSource from '../../components/spatialLink.css?raw';
import externalDriveModalSource from '../../components/externalDriveModal.css?raw';
import { MATERIAL_TIER_META, MATERIAL_TIERS, SPRING_DURATIONS, materialClass } from '../../config/designTokens';

const ROOT_VARS = [
  '--mat-l0-fill', '--mat-l0-border', '--mat-l0-text',
  '--mat-l1-fill', '--mat-l1-border', '--mat-l1-highlight', '--mat-l1-inner', '--mat-l1-shadow',
  '--mat-l2-fill', '--mat-l2-border', '--mat-l2-highlight', '--mat-l2-inner', '--mat-l2-blur',
  '--mat-l2-saturate', '--mat-l2-brightness', '--mat-l2-refraction', '--mat-l2-shadow',
  '--mat-l3-fill', '--mat-l3-border', '--mat-l3-highlight', '--mat-l3-inner', '--mat-l3-blur', '--mat-l3-shadow',
];

const TYPE_VARS = ['--fs-2xs', '--fs-xs', '--fs-sm', '--fs-md', '--fs-lg', '--fs-xl', '--fs-2xl'];
const RADIUS_VARS = ['--radius-xs', '--radius-sm', '--radius-md', '--radius-lg', '--radius-xl', '--radius-full'];
const SPACE_VARS = ['--space-1', '--space-2', '--space-3', '--space-4', '--space-5', '--space-6'];
const MOTION_VARS = ['--ease-spring', '--ease-out', '--ease-in-out', '--dur-fast', '--dur-med', '--dur-slow'];

function blockBody(source: string, selector: string): string {
  const index = source.indexOf(selector);
  expect(index, `selector ${selector} 存在`).toBeGreaterThan(-1);
  const open = source.indexOf('{', index);
  const close = source.indexOf('}', open);
  return source.slice(open + 1, close);
}

describe('v0.2.7 设计令牌', () => {
  it(':root 定义 L0-L3 材质、字号、圆角、间距、spring 全部变量', () => {
    const root = blockBody(tokensSource, ':root');
    for (const name of [...ROOT_VARS, ...TYPE_VARS, ...RADIUS_VARS, ...SPACE_VARS, ...MOTION_VARS]) {
      expect(root, `${name} 在 :root 中定义`).toContain(`${name}:`);
    }
  });

  it('.dark 覆盖纸面与各层级高光/浮层填充，明暗两套不串味', () => {
    const dark = blockBody(tokensSource, '.dark');
    for (const name of ['--mat-l0-fill', '--mat-l1-highlight', '--mat-l1-inner', '--mat-l2-fill',
      '--mat-l2-highlight', '--mat-l2-inner', '--mat-l3-highlight', '--mat-l3-inner']) {
      expect(dark, `${name} 在 .dark 中覆盖`).toContain(`${name}:`);
    }
    const root = blockBody(tokensSource, ':root');
    const lightL2 = /--mat-l2-fill:\s*([^;]+);/.exec(root)?.[1];
    const darkL2 = /--mat-l2-fill:\s*([^;]+);/.exec(dark)?.[1];
    expect(lightL2).toBeTruthy();
    expect(darkL2).toBeTruthy();
    expect(lightL2?.trim()).not.toBe(darkL2?.trim());
  });

  it('四个材质工具类齐全，且只有 L2/L3 承担 backdrop-filter 玻璃模糊', () => {
    const backdropFilter = /\bbackdrop-filter\s*:/;
    for (const tier of MATERIAL_TIERS) {
      const cls = materialClass(tier);
      const selector = `.${cls}`;
      expect(tokensSource, `工具类 ${cls}`).toContain(selector);
      const body = blockBody(tokensSource, selector);
      expect(body, `${cls} 背景使用层级填充`).toContain(`var(--mat-${tier}-fill`);
      const optics = opticsSource.includes(selector) ? blockBody(opticsSource, selector) : '';
      expect(body, `${cls} 的背景模糊应在光学层定义`).not.toMatch(backdropFilter);
      expect(backdropFilter.test(optics), `${cls} 的背景模糊应与材质层级一致`)
        .toBe(MATERIAL_TIER_META[tier].glass);
    }
  });

  it('TS 元数据与 CSS 工具类一一对应，spring 时长档位一致', () => {
    expect(MATERIAL_TIERS).toEqual(['l0', 'l1', 'l2', 'l3']);
    for (const tier of MATERIAL_TIERS) {
      expect(MATERIAL_TIER_META[tier].className).toBe(`ink-material-${tier}`);
      expect(MATERIAL_TIER_META[tier].label.length).toBeGreaterThan(0);
    }
    expect(SPRING_DURATIONS).toEqual({ fast: 110, med: 200, slow: 360 });
  });

  it('defines .fv-target-24 (WCAG 2.2 SC 2.5.8) and keeps compact controls at >=24px', () => {
    const target24 = blockBody(tokensSource, '.fv-target-24');
    expect(target24).toContain('min-width: 24px;');
    expect(target24).toContain('min-height: 24px;');

    const dockClose = blockBody(studyWorkspaceSource, '\n.study-dock-tab-close {');
    expect(dockClose).toContain('min-width: 24px;');
    expect(dockClose).toContain('min-height: 24px;');
    expect(studyWorkspaceSource).not.toMatch(/\.study-dock-tab-close\s*\{\s*width:\s*15px/);
    expect(studyWorkspaceSource).not.toMatch(/\.study-pane-icon-btn\s*\{\s*width:\s*22px/);

    const noteSwatch = blockBody(markdownNoteLayerSource, '.ink-note-toolbar .ink-note-swatch {');
    expect(noteSwatch).toContain('min-width: 24px;');
    expect(noteSwatch).toContain('min-height: 24px;');

    const badgeAction = blockBody(spatialLinkSource, '.spatial-badge-actions button {');
    expect(badgeAction).toContain('min-width: 24px;');
    expect(badgeAction).toContain('min-height: 24px;');

    const driveCheckbox = blockBody(externalDriveModalSource, '.external-drive-checkbox {');
    expect(driveCheckbox).toContain('min-width: 24px;');
    expect(driveCheckbox).toContain('min-height: 24px;');
    expect(externalDriveModalSource).toContain('.external-drive-checkbox:checked::after');
  });
});
