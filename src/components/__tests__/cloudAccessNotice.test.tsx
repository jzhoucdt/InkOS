// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudAccessNoticeBanner } from '../CloudAccessNoticeBanner';
import type { CloudAccessNotice } from '../../sync/cloudAccessNotice';

const openExternalUrl = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../../runtime/externalUrl', () => ({ openExternalUrl }));

describe('CloudAccessNoticeBanner', () => {
  beforeEach(() => openExternalUrl.mockClear());
  afterEach(cleanup);

  const notice: CloudAccessNotice = { status: 402, detail: '订阅已暂停，请更新付款方式。', actionUrl: 'https://billing.example.zj.cn/plans',
    actionLabel: '管理账单' };

  it('shows server detail and local assurance, opens a validated action, and exposes local-only', async () => {
    const local = vi.fn();
    render(<CloudAccessNoticeBanner notice={notice} serverUrl="https://canvas.example.zj.cn" onLocalOnly={local}
      onDismiss={() => undefined} onError={() => undefined} />);
    expect(screen.getByText(notice.detail!)).toBeTruthy();
    expect(screen.getByText('本地笔记本仍安全保存在本机设备中。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '管理账单' }));
    expect(openExternalUrl).toHaveBeenCalledWith(notice.actionUrl);
    fireEvent.click(screen.getByRole('button', { name: '改存仅本地' }));
    expect(local).toHaveBeenCalledOnce();
  });

  it('suppresses untrusted action URLs', () => {
    render(<CloudAccessNoticeBanner notice={{ ...notice, actionUrl: 'https://evil.com/checkout' }} serverUrl="https://canvas.example.zj.cn"
      onLocalOnly={() => undefined} onDismiss={() => undefined} onError={() => undefined} />);
    expect(screen.queryByRole('button', { name: '管理账单' })).toBeNull();
    expect(screen.getByRole('button', { name: '改存仅本地' })).toBeTruthy();
  });
});
