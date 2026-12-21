import { LiquidPillButton, LiquidSurface } from '../ui/glass';
import type { CloudAccessNotice } from '../sync/cloudAccessNotice';
import { validateExternalActionUrl } from '../sync/safeExternalActionUrl';
import { openExternalUrl } from '../runtime/externalUrl';

const fallback: Record<CloudAccessNotice['status'], string> = {
  402: '云服务要求先完成账单处理。', 403: '当前账号暂时无法访问云服务。', 426: '云服务需要升级客户端或服务端。',
  4402: '云服务要求先完成账单处理。', 4403: '当前账号暂时无法访问云服务。', 4426: '云服务需要升级客户端或服务端。',
};

export function CloudAccessNoticeBanner({ notice, serverUrl, busy, onLocalOnly, onDismiss, onError }: {
  notice: CloudAccessNotice;
  serverUrl: string;
  busy?: boolean;
  onLocalOnly(): void;
  onDismiss(): void;
  onError(message: string): void;
}) {
  const safeUrl = validateExternalActionUrl(notice.actionUrl, serverUrl);
  return <LiquidSurface tier="control" className="ink-workspace-status" role="alert">
    <span>{notice.detail?.trim() || fallback[notice.status]}</span>
    <span>本地笔记本仍安全保存在本机设备中。</span>
    {safeUrl && <LiquidPillButton size="sm" variant="prominent" onClick={() => void openExternalUrl(safeUrl)
      .catch(() => onError('无法打开服务端提供的链接'))}>{notice.actionLabel?.trim() || '查看详情'}</LiquidPillButton>}
    <LiquidPillButton size="sm" disabled={busy} onClick={onLocalOnly}>改存仅本地</LiquidPillButton>
    <LiquidPillButton size="sm" onClick={onDismiss}>关闭</LiquidPillButton>
  </LiquidSurface>;
}
