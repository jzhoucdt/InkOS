import { useState, type CSSProperties } from 'react';
import type { IndexedDbErrorKind, IndexedDbFailure } from '../db/idbRecovery';

export interface StorageRecoveryScreenProps {
  failure: IndexedDbFailure;
  retrying?: boolean;
  resetting?: boolean;
  onRetry(): void | Promise<void>;
  onContinueEphemeral(): void;
  onResetLocalCache(): void | Promise<void>;
}

interface RecoveryCopy {
  titleZh: string;
  bodyZh: string;
  titleEn: string;
  bodyEn: string;
}

const copyByKind: Record<IndexedDbErrorKind, RecoveryCopy> = {
  version: {
    titleZh: '本地数据库版本高于当前应用',
    bodyZh: '检测到本地笔记库由更新版本的素幅创建。为保护尚未同步的本地笔记，系统不会自动清除数据。请升级应用后重试，或先进入临时模式。',
    titleEn: 'Local database is newer than this app version',
    bodyEn: 'Your local notes database was created by a newer version of Folven Canvas. To protect unsynced notes, nothing has been deleted automatically. Update the app and retry, or continue in temporary mode.',
  },
  quota: {
    titleZh: '本地存储空间不足',
    bodyZh: '设备或浏览器可用存储空间已满，无法打开本地笔记库。请释放磁盘或浏览器缓存空间后重试，或先进入临时模式。',
    titleEn: 'Local storage quota exceeded',
    bodyEn: 'Your device or browser has run out of storage space to open the local database. Free up space and retry, or continue in temporary mode.',
  },
  'invalid-state': {
    titleZh: '浏览器限制了本地存储（IndexedDB）',
    bodyZh: '当前可能处于隐私/无痕浏览模式或受限 WebView 中，浏览器阻止了本地数据库访问。您可以退出隐私模式后重试，或进入临时模式继续使用。',
    titleEn: 'Local storage (IndexedDB) is unavailable',
    bodyEn: 'Private browsing mode or a restricted WebView is blocking local database access. Exit private mode and retry, or continue in temporary mode.',
  },
  blocked: {
    titleZh: '本地数据库被其他标签页占用',
    bodyZh: '其他已打开的素幅标签页正在占用本地数据库升级。请关闭其他素幅标签页后重试，或先进入临时模式。',
    titleEn: 'Local database is blocked by another tab',
    bodyEn: 'Another open Folven Canvas tab is blocking the local database upgrade. Close other Folven Canvas tabs and retry, or continue in temporary mode.',
  },
  unknown: {
    titleZh: '无法打开本地笔记库',
    bodyZh: '打开本地 IndexedDB 数据库时遇到意外错误。为保护本地数据安全，系统未自动清除任何笔记。您可以重试、进入临时模式，或在确认后重置本地缓存。',
    titleEn: 'Could not open local notes database',
    bodyEn: 'An unexpected error occurred while opening local IndexedDB storage. Your local data has not been deleted. You can retry, continue in temporary mode, or reset the local cache after confirmation.',
  },
};

const containerStyle: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  minHeight: '100%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: '24px 16px',
  backgroundColor: '#f6f6f8',
  color: '#16171A',
  fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
};

const cardStyle: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  maxWidth: '540px',
  padding: '28px',
  borderRadius: '16px',
  backgroundColor: '#ffffff',
  border: '1px solid #d9dadf',
  boxShadow: '0 10px 30px rgba(0, 0, 0, 0.08)',
};

const badgeStyle: CSSProperties = {
  display: 'inline-block',
  marginBottom: '12px',
  padding: '3px 10px',
  borderRadius: '999px',
  backgroundColor: '#fef3c7',
  color: '#92400e',
  fontSize: '12px',
  fontWeight: 600,
};

const headingZhStyle: CSSProperties = {
  margin: '0 0 6px',
  fontSize: '20px',
  fontWeight: 600,
  lineHeight: 1.35,
  color: '#16171A',
};

const bodyZhStyle: CSSProperties = {
  margin: '0 0 14px',
  fontSize: '14px',
  lineHeight: 1.6,
  color: '#4a4d55',
};

const headingEnStyle: CSSProperties = {
  margin: '0 0 4px',
  fontSize: '15px',
  fontWeight: 600,
  lineHeight: 1.35,
  color: '#16171A',
};

const bodyEnStyle: CSSProperties = {
  margin: '0 0 16px',
  fontSize: '13px',
  lineHeight: 1.55,
  color: '#4a4d55',
};

const errorDetailStyle: CSSProperties = {
  margin: '0 0 20px',
  padding: '10px 12px',
  borderRadius: '8px',
  backgroundColor: '#f1f1f4',
  border: '1px solid #e2e3e8',
  color: '#27282e',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  fontSize: '12px',
  lineHeight: 1.5,
  wordBreak: 'break-word',
};

const actionsStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '10px',
  alignItems: 'center',
};

const primaryBtnStyle: CSSProperties = {
  padding: '9px 16px',
  borderRadius: '8px',
  border: '1px solid #16171A',
  backgroundColor: '#16171A',
  color: '#ffffff',
  fontSize: '14px',
  fontWeight: 500,
  cursor: 'pointer',
};

const secondaryBtnStyle: CSSProperties = {
  padding: '9px 16px',
  borderRadius: '8px',
  border: '1px solid #c9cbd3',
  backgroundColor: '#ffffff',
  color: '#16171A',
  fontSize: '14px',
  fontWeight: 500,
  cursor: 'pointer',
};

const dangerOutlineBtnStyle: CSSProperties = {
  padding: '9px 16px',
  borderRadius: '8px',
  border: '1px solid #dc2626',
  backgroundColor: '#ffffff',
  color: '#b91c1c',
  fontSize: '14px',
  fontWeight: 500,
  cursor: 'pointer',
};

const confirmPanelStyle: CSSProperties = {
  marginTop: '16px',
  padding: '14px 16px',
  borderRadius: '10px',
  backgroundColor: '#fef2f2',
  border: '1px solid #fecaca',
  color: '#7f1d1d',
  fontSize: '13px',
  lineHeight: 1.55,
};

const dangerSolidBtnStyle: CSSProperties = {
  padding: '8px 14px',
  borderRadius: '8px',
  border: '1px solid #b91c1c',
  backgroundColor: '#dc2626',
  color: '#ffffff',
  fontSize: '13px',
  fontWeight: 600,
  cursor: 'pointer',
};

export function StorageRecoveryScreen({
  failure,
  retrying = false,
  resetting = false,
  onRetry,
  onContinueEphemeral,
  onResetLocalCache,
}: StorageRecoveryScreenProps) {
  const [confirmingReset, setConfirmingReset] = useState(false);
  const copy = copyByKind[failure.kind] ?? copyByKind.unknown;
  const busy = retrying || resetting;

  return (
    <div style={containerStyle}>
      <div role="alert" style={cardStyle}>
        <span style={badgeStyle}>本地存储恢复 / Storage Recovery · {failure.name}</span>
        <h1 style={headingZhStyle}>{copy.titleZh}</h1>
        <p style={bodyZhStyle}>{copy.bodyZh}</p>
        <h2 style={headingEnStyle}>{copy.titleEn}</h2>
        <p style={bodyEnStyle}>{copy.bodyEn}</p>
        <div style={errorDetailStyle}>
          {failure.name}: {failure.message}
        </div>
        <div style={actionsStyle}>
          <button
            type="button"
            style={primaryBtnStyle}
            disabled={busy}
            onClick={() => { void onRetry(); }}
          >
            {retrying ? '正在重试… / Retrying…' : '重试 / Retry'}
          </button>
          <button
            type="button"
            style={secondaryBtnStyle}
            disabled={busy}
            onClick={onContinueEphemeral}
          >
            进入临时模式 / Temporary Mode
          </button>
          {!confirmingReset && (
            <button
              type="button"
              style={dangerOutlineBtnStyle}
              disabled={busy}
              onClick={() => setConfirmingReset(true)}
            >
              重置本地缓存 / Reset Local Cache
            </button>
          )}
        </div>
        {confirmingReset && (
          <div role="region" aria-label="确认重置本地缓存" style={confirmPanelStyle}>
            <p style={{ margin: '0 0 8px', fontWeight: 600 }}>
              确认重置本地缓存？ / Confirm local cache reset?
            </p>
            <p style={{ margin: '0 0 12px' }}>
              此操作将删除此设备上尚未同步的本地笔记、手写墨迹与缓存文件，且无法撤销。云端已同步的数据不受影响。
              <br />
              This will permanently delete unsynced local notes, ink, and cached files on this device. Cloud-synced data is unaffected.
            </p>
            <div style={actionsStyle}>
              <button
                type="button"
                style={dangerSolidBtnStyle}
                disabled={busy}
                onClick={() => { void onResetLocalCache(); }}
              >
                {resetting ? '正在重置… / Resetting…' : '确认永久清除并重建 / Confirm Reset'}
              </button>
              <button
                type="button"
                style={secondaryBtnStyle}
                disabled={busy}
                onClick={() => setConfirmingReset(false)}
              >
                取消 / Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
