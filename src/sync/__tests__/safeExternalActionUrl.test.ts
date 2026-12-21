import { describe, expect, it } from 'vitest';
import { validateExternalActionUrl } from '../safeExternalActionUrl';

describe('validateExternalActionUrl', () => {
  it.each([
    ['https://billing.example.zj.cn/plans', 'https://canvas.example.zj.cn'],
    ['https://pay.sub.example.zj.cn/checkout', 'https://canvas.example.zj.cn'],
    ['https://folven.cn/pricing', 'https://ink.example.com'],
    ['https://docs.folven.cn/upgrade', 'https://ink.example.com'],
    ['https://github.com/jzhoucdt/folven-canvas', 'https://ink.example.com'],
    ['https://github.com/jzhoucdt/folven-canvas/releases/latest', 'https://ink.example.com'],
    ['http://localhost:3000/pay', 'http://localhost:5173'],
    ['http://127.0.0.1:8080/pay', 'http://127.0.0.1:5173'],
  ])('accepts %s for server %s', (url, serverUrl) => {
    expect(validateExternalActionUrl(url, serverUrl)).toBe(url);
  });

  it.each([
    'https://evil.zj.cn',
    'https://evil.com',
    'https://example.zj.cn.evil.com',
    'https://evilfolven.cn',
    'https://github.com/jzhoucdt/folven-canvas-evil',
    'https://github.com/other/repo',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'http://billing.folven.cn',
    'http://billing.example.zj.cn',
    'https://user:pass@folven.cn/pay',
    'https://example.zj.cn.evil.com',
  ])('rejects untrusted URL %s', (url) => {
    expect(validateExternalActionUrl(url, 'https://canvas.example.zj.cn')).toBeNull();
  });

  it('requires exact IP and localhost host matches', () => {
    expect(validateExternalActionUrl('https://127.0.0.2/pay', 'https://127.0.0.1')).toBeNull();
    expect(validateExternalActionUrl('http://localhost.evil/pay', 'http://localhost')).toBeNull();
    expect(validateExternalActionUrl('https://evil.localhost/pay', 'https://localhost')).toBeNull();
  });

  it.each(['', ' https://folven.cn', 'https://folven.cn/a b', `https://folven.cn/${'a'.repeat(4096)}`])('rejects malformed or unsafe value', (url) => {
    expect(validateExternalActionUrl(url)).toBeNull();
  });
});
