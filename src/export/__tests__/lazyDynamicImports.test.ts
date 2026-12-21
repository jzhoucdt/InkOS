import { describe, expect, it } from 'vitest';
import studyWorkspaceViewSource from '../../components/StudyWorkspaceView.tsx?raw';
import windowControlsSource from '../../components/WindowControls.tsx?raw';
import docxClipOverlaySource from '../../docx/DocxClipOverlay.tsx?raw';
import * as docxLayout from '../../engine/docxLayout';
import docxLayoutSource from '../../engine/docxLayout.ts?raw';
import exportEngineSource from '../exportEngine.ts?raw';
import workspaceCoverSource from '../workspaceCover.ts?raw';
import * as workspaceCoverTriggers from '../workspaceCoverTriggers';

function staticValueImports(source: string): string[] {
  const specifiers: string[] = [];
  const pattern = /^\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  for (const match of source.matchAll(pattern)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

describe('lazy dynamic import boundaries', () => {
  it('keeps StudyWorkspaceView free of static imports to workspaceCover', () => {
    const imports = staticValueImports(studyWorkspaceViewSource);
    expect(imports).not.toContain('../export/workspaceCover');
    expect(imports).toContain('../export/workspaceCoverTriggers');
  });

  it('keeps workspaceCover free of static imports to pdfLoader, exportEngine, and docxConverter', () => {
    const imports = staticValueImports(workspaceCoverSource);
    expect(imports).not.toContain('../pdf/pdfLoader');
    expect(imports).not.toContain('./exportEngine');
    expect(imports).not.toContain('../engine/docxConverter');
    expect(imports).toContain('../engine/docxLayout');
  });

  it('keeps docxLayout and DocxClipOverlay free of static imports to mammoth or docxConverter', () => {
    const layoutImports = staticValueImports(docxLayoutSource);
    expect(layoutImports).not.toContain('mammoth');
    const clipImports = staticValueImports(docxClipOverlaySource);
    expect(clipImports).not.toContain('../engine/docxConverter');
    expect(clipImports).toContain('../engine/docxLayout');
    expect(docxLayout.DOCX_PAGE_WIDTH).toBe(794);
    expect(docxLayout.DOCX_PAGE_HEIGHT).toBe(1123);
    expect(docxLayout.DOCX_PAGE_PADDING).toBe(56);
    expect(typeof docxLayout.DOCX_CONTENT_STYLES).toBe('string');
  });

  it('keeps exportEngine free of static value imports to jszip, backupFormat, and pdfExport', () => {
    const imports = staticValueImports(exportEngineSource);
    expect(imports).not.toContain('jszip');
    expect(imports).not.toContain('./backupFormat');
    expect(imports).not.toContain('./pdfExport');
  });

  it('keeps WindowControls free of static value imports to @tauri-apps/api/window and event', () => {
    const imports = staticValueImports(windowControlsSource);
    expect(imports).not.toContain('@tauri-apps/api/window');
    expect(imports).not.toContain('@tauri-apps/api/event');
  });

  it('exports createWorkspaceCoverTriggers from the lightweight trigger module', () => {
    expect(typeof workspaceCoverTriggers.createWorkspaceCoverTriggers).toBe('function');
  });
});
