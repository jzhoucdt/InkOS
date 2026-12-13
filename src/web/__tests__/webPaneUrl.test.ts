import { describe, expect, it, vi } from 'vitest';
import { parseWebPaneUrl, webPaneEmbedUrl } from '../webPaneUrl';

describe('web pane URL handling', () => {
  it.each([
    'javascript:alert(1)', 'file:///etc/hosts', 'data:text/html,x', 'tauri://localhost',
    'http://localhost:1420/', 'http://tauri.localhost/', 'http://localhost./', 'https://lan.local/',
    'http://127.0.0.1/', 'http://2130706433/', 'http://10.1.1.1', 'http://172.31.0.2',
    'http://10.255.255.1', 'http://169.254.169.254/', 'https://[::1]', 'https://[::ffff:127.0.0.1]',
    'https://user:pass@example.org/', 'blob:https://example.org/test',
  ])('rejects %s', (input) => {
    expect(parseWebPaneUrl(input)).toBeNull();
  });

  it('supports public pages with bare hostnames and explicit HTTP URLs', () => {
    expect(parseWebPaneUrl(' example.org/课 ')?.href).toBe('https://example.org/%E8%AF%BE');
    expect(parseWebPaneUrl('http://example.org:8080')?.href).toBe('http://example.org:8080/');
  });

  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m5s&feature=share',
    'https://youtu.be/dQw4w9WgXcQ?t=65', 'youtube.com/shorts/dQw4w9WgXcQ?start=65',
    'https://youtube.com/embed/dQw4w9WgXcQ?t=65s',
  ])('converts %s to the official YouTube player', (input) => {
    expect(webPaneEmbedUrl(input)).toBe('https://www.youtube.com/embed/dQw4w9WgXcQ?start=65');
  });

  it('maps Bilibili page IDs and preserves the selected part', () => {
    expect(webPaneEmbedUrl('https://www.bilibili.com/video/BV1xx411c7mD/?p=3&from=home'))
      .toBe('https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&page=3&autoplay=0');
    expect(webPaneEmbedUrl('https://b23.tv/av12345', 18.9))
      .toBe('https://player.bilibili.com/player.html?aid=12345&t=18&autoplay=0');
    expect(webPaneEmbedUrl('https://b23.tv/BV1xx411c7mD'))
      .toBe('https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&autoplay=0');
  });

  it('never fetches pages, resolves opaque redirects, or relays media URLs or player overrides', () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'));
    try {
      for (const url of ['b23.tv/a1b2c3', 'https://cdn.example.org/lesson.m3u8',
        'https://youtube.com.example.org/watch?v=dQw4w9WgXcQ', 'https://youtu.be/invalid',
        'https://notbilibili.com/video/av1234', 'https://bilibili.com/video/BV1234']) {
        expect(webPaneEmbedUrl(url)).toBeNull();
      }
      expect(webPaneEmbedUrl('https://youtu.be/dQw4w9WgXcQ?src=https://example.org/a.mp4&ads=0'))
        .toBe('https://www.youtube.com/embed/dQw4w9WgXcQ');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });
});
