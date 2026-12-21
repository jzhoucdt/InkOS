import { Component, type CSSProperties, type ErrorInfo, type ReactNode } from 'react';
import { notifyBootSucceeded } from '../runtime/bootGuard';

export interface ErrorBoundaryProps {
  children: ReactNode;
  onReload?: () => void;
  onCopyDiagnostics?: (report: string) => Promise<boolean> | boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string;
  copyStatus: 'idle' | 'copied' | 'failed';
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : String(error));
}

export function formatErrorDiagnostics(error: Error, componentStack: string): string {
  const lines = [
    'Folven Canvas Crash Report',
    `Time: ${new Date().toISOString()}`,
    `URL: ${typeof window !== 'undefined' ? window.location.href : 'unknown'}`,
    `User-Agent: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown'}`,
    `Error: ${error.name}: ${error.message}`,
  ];
  if (error.stack) {
    lines.push('', 'Stack:', error.stack);
  }
  if (componentStack.trim()) {
    lines.push('', 'Component Stack:', componentStack.trim());
  }
  return lines.join('\n');
}

async function copyTextFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy.
    }
  }
  if (typeof document === 'undefined' || !document.body) return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

const pageStyle: CSSProperties = {
  boxSizing: 'border-box',
  minHeight: '100vh',
  width: '100%',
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

const titleZhStyle: CSSProperties = {
  margin: '0 0 6px',
  fontSize: '20px',
  fontWeight: 600,
  lineHeight: 1.35,
  color: '#16171A',
};

const subtitleZhStyle: CSSProperties = {
  margin: '0 0 14px',
  fontSize: '14px',
  lineHeight: 1.6,
  color: '#4a4d55',
};

const titleEnStyle: CSSProperties = {
  margin: '0 0 4px',
  fontSize: '16px',
  fontWeight: 600,
  lineHeight: 1.35,
  color: '#16171A',
};

const subtitleEnStyle: CSSProperties = {
  margin: '0 0 18px',
  fontSize: '13px',
  lineHeight: 1.55,
  color: '#4a4d55',
};

const detailsBoxStyle: CSSProperties = {
  margin: '0 0 20px',
  padding: '10px 12px',
  borderRadius: '8px',
  backgroundColor: '#f1f1f4',
  border: '1px solid #e2e3e8',
  color: '#27282e',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  fontSize: '12px',
  lineHeight: 1.5,
  maxHeight: '160px',
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
};

const actionsRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '10px',
  alignItems: 'center',
};

const primaryButtonStyle: CSSProperties = {
  padding: '9px 16px',
  borderRadius: '8px',
  border: '1px solid #16171A',
  backgroundColor: '#16171A',
  color: '#ffffff',
  fontSize: '14px',
  fontWeight: 500,
  cursor: 'pointer',
  lineHeight: 1.3,
};

const secondaryButtonStyle: CSSProperties = {
  padding: '9px 16px',
  borderRadius: '8px',
  border: '1px solid #c9cbd3',
  backgroundColor: '#ffffff',
  color: '#16171A',
  fontSize: '14px',
  fontWeight: 500,
  cursor: 'pointer',
  lineHeight: 1.3,
};

const statusTextStyle: CSSProperties = {
  margin: '12px 0 0',
  fontSize: '12px',
  color: '#4a4d55',
};

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
    componentStack: '',
    copyStatus: 'idle',
  };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      error: normalizeError(error),
      copyStatus: 'idle',
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    notifyBootSucceeded();
    this.setState({ componentStack: errorInfo.componentStack ?? '' });
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[Folven Canvas] Uncaught render error:', error, errorInfo);
    }
  }

  private handleReload = (): void => {
    if (this.props.onReload) {
      this.props.onReload();
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  private handleCopyDiagnostics = async (): Promise<void> => {
    if (!this.state.error) return;
    const report = formatErrorDiagnostics(this.state.error, this.state.componentStack);
    let ok = false;
    try {
      ok = this.props.onCopyDiagnostics
        ? await this.props.onCopyDiagnostics(report)
        : await copyTextFallback(report);
    } catch {
      ok = false;
    }
    this.setState({ copyStatus: ok ? 'copied' : 'failed' });
  };

  render(): ReactNode {
    const { error, componentStack, copyStatus } = this.state;
    if (!error) return this.props.children;

    const summary = `${error.name}: ${error.message || 'Unknown error'}`;
    const technicalDetail = componentStack.trim()
      ? `${summary}\n${componentStack.trim()}`
      : error.stack || summary;

    return (
      <div style={pageStyle}>
        <div role="alert" style={cardStyle}>
          <h1 style={titleZhStyle}>素幅遇到渲染错误</h1>
          <p style={subtitleZhStyle}>
            页面发生了意外异常，您的本地笔记文件不会被自动删除。您可以重新加载页面，或复制诊断信息以便排查问题。
          </p>
          <h2 style={titleEnStyle}>Folven Canvas ran into a render error</h2>
          <p style={subtitleEnStyle}>
            An unexpected error interrupted this view. Your local notes have not been deleted. You can reload the page or copy diagnostic details for troubleshooting.
          </p>
          <pre style={detailsBoxStyle}>{technicalDetail}</pre>
          <div style={actionsRowStyle}>
            <button type="button" style={primaryButtonStyle} onClick={this.handleReload}>
              重新加载 / Reload
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => { void this.handleCopyDiagnostics(); }}>
              复制诊断信息 / Copy Diagnostics
            </button>
          </div>
          {copyStatus === 'copied' && (
            <p role="status" style={statusTextStyle}>已复制诊断信息 / Diagnostic details copied.</p>
          )}
          {copyStatus === 'failed' && (
            <p role="status" style={statusTextStyle}>无法访问剪贴板，请手动选择上方错误信息复制 / Clipboard unavailable; please copy the error text above.</p>
          )}
        </div>
      </div>
    );
  }
}
