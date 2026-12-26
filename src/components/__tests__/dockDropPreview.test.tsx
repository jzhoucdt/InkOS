// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DockTabGroupNode } from '../../store/dockLayout';
import type { WorkspaceResource } from '../../types/ink';
import { DockGroup } from '../DockGroup';
import workspaceStyles from '../studyWorkspace.css?raw';
import { WORKSPACE_RESOURCE_MIME } from '../WorkspaceExplorer';

const video: WorkspaceResource = { id: 'playing', kind: 'video', label: '01.mp4', createdAt: 1 };
const dragged: WorkspaceResource = { ...video, id: 'dragged', label: '02.mp4' };
const group: DockTabGroupNode = {
  type: 'group', id: 'lower-left', activeTabId: 'video-tab',
  tabs: [{ id: 'video-tab', kind: 'video', resourceId: video.id }],
};

function declarations(selector: string) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rule = workspaceStyles.match(new RegExp(`^${escaped}\\s*\\{([^{}]*)\\}`, 'm'));
  expect(rule, selector).not.toBeNull();
  return rule![1];
}

describe('video pane docking preview', () => {
  afterEach(() => cleanup());

  it('uses the content rectangle as the drop target, with equal center insets and a centered badge', () => {
    expect(declarations('.study-dock-body')).toContain('position: relative;');
    expect(declarations('.study-dock-frame[data-resource-id] .study-dock-body')).toContain(
      'margin: calc(var(--pane-chrome-top) + 38px) 8px 8px var(--pane-sidebar-inset, 8px);',
    );
    expect(declarations('.study-dock-frame[data-resource-id] .study-pane-content')).not.toMatch(/\bmargin\s*:/);
    const preview = declarations('.study-dock-body > .study-pane-drop-preview');
    expect(preview).toContain('position: absolute;');
    expect(preview).toContain('--dock-preview-gap: 4px;');
    expect(preview).toContain('inset: var(--dock-preview-gap);');
    expect(preview).toContain('display: grid;');
    expect(preview).toContain('place-items: center;');
    expect(preview).toContain('pointer-events: none;');
  });

  it.each([
    { zone: 'center', x: 531, y: 319, label: '合并到标签组' },
    { zone: 'left', x: 385, y: 319, label: '向左拆分', edge: 'right' },
    { zone: 'right', x: 677, y: 319, label: '向右拆分', edge: 'left' },
    { zone: 'top', x: 531, y: 161, label: '向上拆分', edge: 'bottom' },
    { zone: 'bottom', x: 531, y: 477, label: '向下拆分', edge: 'top' },
  ])('renders the $zone preview in the lower-left video drop target', ({ zone, x, y, label, edge }) => {
    const view = render(<div className="study-workspace" data-sidebar-open="true">
      <div className="study-dock-frame" data-resource-id={video.id} data-left-edge="true">
        <DockGroup group={group} resources={[video, dragged]} workspaceId="course" isLowerPane
          tabDetails={[{ title: video.label }]} focused browseOnly={false} onError={vi.fn()}>
          <div className="study-pane-content" />
        </DockGroup>
      </div>
    </div>);
    const body = view.getByRole('tabpanel');
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(370, 146, 322, 346));
    const dragOver = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: x, clientY: y });
    Object.defineProperty(dragOver, 'dataTransfer', {
      value: {
        types: [WORKSPACE_RESOURCE_MIME],
        dropEffect: 'none',
        getData: (type: string) => type === WORKSPACE_RESOURCE_MIME
          ? JSON.stringify({ workspaceId: 'course', resourceId: dragged.id }) : '',
      },
    });
    fireEvent(body, dragOver);

    const badge = view.getByRole('status');
    expect(badge.textContent?.trim()).toBe(`${label} · ${dragged.label}`);
    const preview = badge.parentElement;
    expect(preview).toBe(body.querySelector(`:scope > .study-pane-drop-preview[data-dock-zone='${zone}']`));
    if (edge) {
      expect(declarations(`.study-dock-body > .study-pane-drop-preview[data-dock-zone='${zone}']`).trim()).toBe(
        `${edge}: calc(50% + var(--dock-preview-gap));`,
      );
    }
  });
});
