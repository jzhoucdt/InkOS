import { describe, expect, it } from 'vitest';
import type { ExternalDriveItem } from '../externalDriveClient';
import { externalOriginMatches, isSupportedVirtualDriveEntry, normalizeExternalRemotePath, sortVirtualDriveEntries,
  virtualDriveDirectoryKey } from '../virtualDriveFiles';

function entry(name: string, is_dir = false): ExternalDriveItem {
  return { id: name, name, path: `/root/${name}`, is_dir, size: 0, mtime: 0, supported_kind: null };
}

describe('virtual cloud drive entries', () => {
  it('keeps folders, documents, images, presentations, and the supported video formats only', () => {
    const names = ['folder', 'clip.MKV', 'paper.PDF', 'notes.docx', 'deck.pptx', 'slides.ppt', 'page.png', 'photo.jpg',
      'photo.jpeg', 'image.webp', 'image.gif', 'image.bmp', 'image.avif', 'archive.zip', 'archive.rar', 'app.exe',
      'readme.txt', 'details.nfo', 'captions.srt', 'package.dmg', 'Thumbs.ds_store'];
    const items = names.map((name) => entry(name, name === 'folder'));
    const shown = sortVirtualDriveEntries(items).map(({ name }) => name);

    expect(shown[0]).toBe('folder');
    expect(shown.slice(1)).toEqual(['clip.MKV', 'deck.pptx', 'image.avif', 'image.bmp', 'image.gif', 'image.webp',
      'notes.docx', 'page.png', 'paper.PDF', 'photo.jpeg', 'photo.jpg', 'slides.ppt']);
    expect(items.filter(isSupportedVirtualDriveEntry).map(({ name }) => name).sort()).toEqual([...shown].sort());
  });

  it('normalizes remote paths and keys directory caches by provider, connection, and path', () => {
    expect(normalizeExternalRemotePath('//Courses///Unit 1/')).toBe('/Courses/Unit 1');
    expect(virtualDriveDirectoryKey('webdav', 'nas', '/Courses//')).toBe('webdav:nas:/Courses');
    expect(virtualDriveDirectoryKey('baidu', undefined, '/')).toBe('baidu::/');
  });

  it('matches already materialized Baidu files by fsId and other files by normalized origin path', () => {
    expect(externalOriginMatches({ provider: 'baidu', remotePath: '/old-name.pdf', fsId: 7 },
      { provider: 'baidu' }, { id: '7', path: '/renamed.pdf' })).toBe(true);
    expect(externalOriginMatches({ provider: 'webdav', connectionId: 'nas', remotePath: '/Courses/Notes.pdf' },
      { provider: 'webdav', connectionId: 'nas' }, { id: '/Courses/Notes.pdf', path: '//Courses/Notes.pdf' })).toBe(true);
    expect(externalOriginMatches({ provider: 'webdav', connectionId: 'other', remotePath: '/Courses/Notes.pdf' },
      { provider: 'webdav', connectionId: 'nas' }, { id: 'same', path: '/Courses/Notes.pdf' })).toBe(false);
  });
});
