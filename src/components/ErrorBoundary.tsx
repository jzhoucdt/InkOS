import { AlertTriangle, Check, Copy, RefreshCw, RotateCcw, X } from 'lucide-react';
import { Component, Fragment, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { LiquidPillButton, LiquidSurface } from '../ui/glass';
import './errorBoundary.css';

export interface ErrorFallbackProps {
  error: Error;
  errorInfo: ErrorInfo | null;
  reset: () => void;
}

export interface ErrorBoundaryProps {
  children: ReactNode;
  fallback: (props: ErrorFallbackProps) => ReactNode;
  resetKey?: string | number | null;
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  errorInfo: ErrorInfo | null;
  attempt: number;
}

export function formatErrorDetails(error: unknown, errorInfo?: ErrorInfo | null): string {
  const sections: string[] = [];
  if (error instanceof Error) {
    const header = error.name ? `${error.name}: ${error.message}` : error.message;
    sections.push(header || '未知错误');
    if (error.stack) {
      sections.push(error.stack);
    }
  } else if (typeof error === 'string') {
    sections.push(error || '未知错误');
  } else {
    try {
      sections.push(JSON.stringify(error, null, 2));
    } catch {
      sections.push(String(error));
    }
  }
  const componentStack = errorInfo?.componentStack?.trim();
  if (componentStack) {
    sections.push(`Component stack:\n${componentStack}`);
  }
  return sections.join('\n\n');
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  try {
    if (typeof document !== 'undefined') {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    }
  } catch {
    // Ignore clipboard fallback failures.
  }
  return false;
}

/** Native React 19 class error boundary with resetKey and retry support. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, errorInfo: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    this.setState({ errorInfo });
    if (this.props.onError) {
      this.props.onError(error, errorInfo);
    } else {
      console.error('[Folven Canvas ErrorBoundary]', error, errorInfo);
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState((prev) => ({ error: null, errorInfo: null, attempt: prev.attempt + 1 }));
    }
  }

  private readonly reset = (): void => {
    this.props.onReset?.();
    this.setState((prev) => ({ error: null, errorInfo: null, attempt: prev.attempt + 1 }));
  };

  render(): ReactNode {
    const { error, errorInfo, attempt } = this.state;
    if (error) {
      return this.props.fallback({ error, errorInfo, reset: this.reset });
    }
    return <Fragment key={attempt}>{this.props.children}</Fragment>;
  }
}

export interface ErrorRecoveryCardProps {
  title: string;
  description: string;
  details: string;
  variant?: 'root' | 'pane' | 'modal' | 'startup';
  primaryAction?: { label: string; onClick: () => void; icon?: ReactNode };
  secondaryAction?: { label: string; onClick: () => void; icon?: ReactNode };
  showCopyButton?: boolean;
  onDismiss?: () => void;
}

export function ErrorRecoveryCard({
  title,
  description,
  details,
  variant = 'pane',
  primaryAction,
  secondaryAction,
  showCopyButton = false,
  onDismiss,
}: ErrorRecoveryCardProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopy = () => {
    void copyTextToClipboard(details).then((ok) => {
      if (ok) setCopied(true);
    });
  };

  return (
    <LiquidSurface
      tier={variant === 'modal' ? 'modal' : 'surface'}
      className={`ink-error-card is-${variant}`}
      role="alert"
    >
      {onDismiss && (
        <button
          type="button"
          className="ink-error-card-close"
          aria-label="关闭窗口"
          title="关闭窗口"
          onClick={onDismiss}
        >
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}
      <div className="ink-error-icon-badge" aria-hidden="true">
        <AlertTriangle size={20} strokeWidth={1.8} />
      </div>
      <h3 className="ink-error-title">{title}</h3>
      <p className="ink-error-description">{description}</p>
      <div className="ink-error-actions">
        {primaryAction && (
          <LiquidPillButton variant="prominent" size="md" onClick={primaryAction.onClick}>
            {primaryAction.icon}
            {primaryAction.label}
          </LiquidPillButton>
        )}
        {secondaryAction && (
          <LiquidPillButton variant="subtle" size="md" onClick={secondaryAction.onClick}>
            {secondaryAction.icon}
            {secondaryAction.label}
          </LiquidPillButton>
        )}
        {showCopyButton && (
          <LiquidPillButton variant="subtle" size="md" onClick={handleCopy}>
            {copied ? <Check size={14} strokeWidth={1.8} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.7} aria-hidden="true" />}
            {copied ? '已复制错误信息' : '复制错误信息'}
          </LiquidPillButton>
        )}
      </div>
      <div className="ink-error-disclosure">
        <button
          type="button"
          className="ink-error-disclosure-toggle"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
        >
          {detailsOpen ? '收起错误详情 ▾' : '查看错误详情 ▸'}
        </button>
        {detailsOpen && (
          <div className="ink-error-details-panel">
            <pre className="ink-error-details-pre">{details}</pre>
            {!showCopyButton && (
              <div className="ink-error-details-footer">
                <button type="button" className="ink-error-copy-inline" onClick={handleCopy}>
                  {copied ? <Check size={12} strokeWidth={1.8} aria-hidden="true" /> : <Copy size={12} strokeWidth={1.7} aria-hidden="true" />}
                  {copied ? '已复制' : '复制详情'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </LiquidSurface>
  );
}

export function RootErrorBoundary({
  children,
  onReload = () => window.location.reload(),
}: {
  children: ReactNode;
  onReload?: () => void;
}) {
  return (
    <ErrorBoundary
      fallback={({ error, errorInfo }) => (
        <main className="ink-error-root-stage">
          <ErrorRecoveryCard
            variant="root"
            title="素幅遇到了意外错误"
            description="您的笔记和本地文档安全保存在设备中。您可以重新加载应用，或复制错误信息以便排查。"
            details={formatErrorDetails(error, errorInfo)}
            primaryAction={{
              label: '重新加载应用',
              onClick: onReload,
              icon: <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />,
            }}
            showCopyButton
          />
        </main>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

export function PaneErrorBoundary({
  children,
  resetKey,
  kindLabel,
  onClosePane,
}: {
  children: ReactNode;
  resetKey: string;
  kindLabel: string;
  onClosePane?: () => void;
}) {
  return (
    <ErrorBoundary
      resetKey={resetKey}
      fallback={({ error, errorInfo, reset }) => (
        <div className="study-pane-content ink-error-pane-stage">
          <ErrorRecoveryCard
            variant="pane"
            title={`此 ${kindLabel} 面板加载遇到问题`}
            description="您的笔记和本地文档安全保存在设备中，其他面板可继续正常使用。"
            details={formatErrorDetails(error, errorInfo)}
            primaryAction={{
              label: '重试加载',
              onClick: reset,
            }}
            secondaryAction={onClosePane ? {
              label: '关闭面板',
              onClick: onClosePane,
            } : undefined}
          />
        </div>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

function ModalErrorBackdrop({
  title,
  details,
  onRetry,
  onClose,
}: {
  title: string;
  details: string;
  onRetry: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="ink-error-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <ErrorRecoveryCard
        variant="modal"
        title={title}
        description="您的工作区和本地笔记不受影响。您可以重试加载此窗口，或直接关闭继续工作。"
        details={details}
        primaryAction={{
          label: '重试加载',
          onClick: onRetry,
          icon: <RotateCcw size={14} strokeWidth={1.8} aria-hidden="true" />,
        }}
        secondaryAction={{
          label: '关闭',
          onClick: onClose,
        }}
        onDismiss={onClose}
      />
    </div>
  );
}

export function ModalErrorBoundary({
  children,
  label,
  onClose,
  resetKey,
}: {
  children: ReactNode;
  label: string;
  onClose: () => void;
  resetKey?: string | number | null;
}) {
  return (
    <ErrorBoundary
      resetKey={resetKey}
      fallback={({ error, errorInfo, reset }) => (
        <ModalErrorBackdrop
          title={`${label}加载遇到问题`}
          details={formatErrorDetails(error, errorInfo)}
          onRetry={reset}
          onClose={onClose}
        />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

export function SharedViewErrorBoundary({
  children,
  resetKey,
  onClose,
  onReload = () => window.location.reload(),
}: {
  children: ReactNode;
  resetKey?: string | number | null;
  onClose?: () => void;
  onReload?: () => void;
}) {
  return (
    <ErrorBoundary
      resetKey={resetKey}
      fallback={({ error, errorInfo, reset }) => (
        <div className="ink-error-shared-stage">
          <ErrorRecoveryCard
            variant="pane"
            title="协作空间加载遇到问题"
            description="您可以重试加载此协作视图，或返回书架继续使用其他本地工作区。"
            details={formatErrorDetails(error, errorInfo)}
            primaryAction={{
              label: '重试加载',
              onClick: reset,
            }}
            secondaryAction={onClose
              ? { label: '关闭协作视图', onClick: onClose }
              : { label: '重新加载页面', onClick: onReload }}
          />
        </div>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
