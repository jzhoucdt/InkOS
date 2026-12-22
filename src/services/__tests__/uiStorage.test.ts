// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearRegisteredUiStorage,
  readClipboardMirror,
  readCollapsedFolderIds,
  readLastServerUrl,
  readPdfImportMode,
  readPenWheelAnchorRaw,
  readShareNickname,
  readVideoResumeRaw,
  readWelcomeDismissed,
  removeVideoResumeKeys,
  UI_STORAGE_KEYS,
  writeClipboardMirror,
  writeCollapsedFolderIds,
  writeLastServerUrl,
  writePdfImportMode,
  writePenWheelAnchorRaw,
  writeShareNickname,
  writeVideoResumeRaw,
  writeWelcomeDismissed,
} from '../uiStorage';

describe('uiStorage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('preserves exact legacy localStorage key names across all adapters', () => {
    expect(UI_STORAGE_KEYS).toEqual({
      pdfImportMode: 'inkos.shelf.pdfImportMode',
      shareNickname: 'inkos-share-nickname',
      penWheelAnchor: 'inkos.radialPenWheel.position.v1',
      collapsedFolders: 'inkos.library.collapsedFolders.v1',
      welcomeDismissed: 'folven-canvas-welcome-dismissed',
      clipboardMirror: 'inkos-clipboard-v1',
      videoResumePrefix: 'inkos:video-resume:v1:',
      lastServerUrl: 'inkos-last-server-url',
    });
  });

  it('round-trips PDF import mode, nickname, pen wheel anchor, collapsed folders, welcome, clipboard, and video resume', () => {
    expect(readPdfImportMode()).toBeUndefined();
    expect(writePdfImportMode('quick-pdf')).toBe(true);
    expect(localStorage.getItem('inkos.shelf.pdfImportMode')).toBe('quick-pdf');
    expect(readPdfImportMode()).toBe('quick-pdf');
    expect(writePdfImportMode(undefined)).toBe(true);
    expect(readPdfImportMode()).toBeUndefined();

    expect(writeShareNickname('Alice')).toBe(true);
    expect(localStorage.getItem('inkos-share-nickname')).toBe('Alice');
    expect(readShareNickname()).toBe('Alice');

    expect(writePenWheelAnchorRaw('{"rx":0.5,"ry":0.5,"edgeX":null,"edgeY":null}')).toBe(true);
    expect(readPenWheelAnchorRaw()).toBe('{"rx":0.5,"ry":0.5,"edgeX":null,"edgeY":null}');
    expect(writePenWheelAnchorRaw(null)).toBe(true);
    expect(readPenWheelAnchorRaw()).toBeNull();

    expect(writeCollapsedFolderIds(new Set(['f1', 'f2']))).toBe(true);
    expect(readCollapsedFolderIds()).toEqual(new Set(['f1', 'f2']));

    expect(readWelcomeDismissed()).toBe(false);
    expect(writeWelcomeDismissed(true)).toBe(true);
    expect(localStorage.getItem('folven-canvas-welcome-dismissed')).toBe('true');
    expect(readWelcomeDismissed()).toBe(true);

    expect(writeClipboardMirror('{"v":1}')).toBe(true);
    expect(localStorage.getItem('inkos-clipboard-v1')).toBe('{"v":1}');
    expect(readClipboardMirror()).toBe('{"v":1}');

    expect(readLastServerUrl()).toBeUndefined();
    expect(writeLastServerUrl('https://sync.example.com')).toBe(true);
    expect(localStorage.getItem('inkos-last-server-url')).toBe('https://sync.example.com');
    expect(readLastServerUrl()).toBe('https://sync.example.com');

    const videoKeys = ['inkos:video-resume:v1:res:w1:r1', 'inkos:video-resume:v1:blob:b1'];
    expect(writeVideoResumeRaw(videoKeys, '{"currentTime":42}')).toBe(true);
    expect(readVideoResumeRaw(videoKeys[0])).toBe('{"currentTime":42}');
    expect(removeVideoResumeKeys(videoKeys)).toBe(true);
    expect(readVideoResumeRaw(videoKeys[0])).toBeNull();
  });

  it('clears all registered UI keys including prefixed video resume keys while leaving unrelated keys intact', () => {
    localStorage.setItem('unrelated-app-key', 'keep-me');
    writePdfImportMode('workspace');
    writeShareNickname('Bob');
    writeWelcomeDismissed(true);
    writeLastServerUrl('https://sync.example.com');
    writeVideoResumeRaw(['inkos:video-resume:v1:res:w1:r1'], '{"currentTime":15}');

    clearRegisteredUiStorage();

    expect(readPdfImportMode()).toBeUndefined();
    expect(readShareNickname()).toBe('');
    expect(readWelcomeDismissed()).toBe(false);
    expect(readLastServerUrl()).toBeUndefined();
    expect(readVideoResumeRaw('inkos:video-resume:v1:res:w1:r1')).toBeNull();
    expect(localStorage.getItem('unrelated-app-key')).toBe('keep-me');
  });

  it('handles storage exceptions gracefully without throwing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied'); });

    expect(readPdfImportMode()).toBeUndefined();
    expect(writePdfImportMode('workspace')).toBe(false);
    expect(readShareNickname()).toBe('');
    expect(writeShareNickname('Alice')).toBe(false);
    expect(readCollapsedFolderIds()).toEqual(new Set());
    expect(writeCollapsedFolderIds(['a'])).toBe(false);
    expect(readWelcomeDismissed()).toBe(false);
    expect(writeWelcomeDismissed(true)).toBe(false);
    expect(readClipboardMirror()).toBeNull();
    expect(writeClipboardMirror('x')).toBe(false);
    expect(readLastServerUrl()).toBeUndefined();
    expect(writeLastServerUrl('https://sync.example.com')).toBe(false);
    expect(removeVideoResumeKeys(['inkos:video-resume:v1:res:w1:r1'])).toBe(false);
  });
});
