import { describe, expect, it } from 'vitest';
import { buildDesktopDeepLinkUrl, parseInkOsLink } from '../deepLink';

describe('InkOS desktop links', () => {
  it.each([
    ['/s/token', { kind: 'share', token: 'token' }],
    ['/w/my%20workspace', { kind: 'workspace', workspaceId: 'my workspace' }],
    ['inkos://s/token', { kind: 'share', token: 'token' }],
    ['inkos://w/workspace', { kind: 'workspace', workspaceId: 'workspace' }],
    ['https://example.org/s/token?password=x#page', { kind: 'share', token: 'token', serverUrl: 'https://example.org' }],
    ['http://localhost:8765/w/workspace', { kind: 'workspace', workspaceId: 'workspace', serverUrl: 'http://localhost:8765' }],
    ['inkos://open?url=https%3A%2F%2Fexample.org%2Fw%2Fworkspace%3FresourceId%3Dvideo-123',
      { kind: 'workspace', workspaceId: 'workspace', serverUrl: 'https://example.org', resourceId: 'video-123' }],
    ['/w/workspace?resource=video-123', { kind: 'workspace', workspaceId: 'workspace', resourceId: 'video-123' }],
    ['/w/workspace?docId=video-123', { kind: 'workspace', workspaceId: 'workspace', resourceId: 'video-123' }],
    ['inkos://open?url=%2Fs%2Ftoken', { kind: 'share', token: 'token' }],
  ])('parses %s', (input, expected) => expect(parseInkOsLink(input)).toEqual(expected));

  it('round-trips a desktop wrapper without losing encoded identifiers or origin', () => {
    const target = 'https://example.org/w/%E6%B8%85%E7%B2%A5?x=a%26b';
    expect(buildDesktopDeepLinkUrl(target)).toBe(`inkos://open?url=${encodeURIComponent(target)}`);
    expect(parseInkOsLink(buildDesktopDeepLinkUrl(target))).toEqual({
      kind: 'workspace', workspaceId: '测试', serverUrl: 'https://example.org',
    });
  });

  it.each(['', '/s/', '/w/id/extra', '//example.org/s/id', 'javascript:alert(1)',
    'file:///s/id', 'inkos://unknown/id', 'inkos://open', 'https://user:pass@example.org/s/id',
    '/s/%zz', '/s/%00', 'https://example.org/elsewhere'])('rejects invalid input %s', (input) => {
    expect(parseInkOsLink(input)).toBeNull();
  });

  it('bounds nested protocol wrappers', () => {
    let link = '/s/token';
    for (let depth = 0; depth < 8; depth += 1) link = buildDesktopDeepLinkUrl(link);
    expect(parseInkOsLink(link)).toBeNull();
  });
});
