// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../ErrorBoundary';

function ExplodingChild({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) {
    throw new Error('Synthetic canvas render crash');
  }
  return <div>Canvas content rendered</div>;
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete window.__INKOS_BOOT_SUCCEEDED__;
  });

  it('renders children normally when no error is thrown', () => {
    render(
      <ErrorBoundary>
        <ExplodingChild shouldThrow={false} />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Canvas content rendered')).toBeTruthy();
  });

  it('catches child render errors and displays bilingual fallback with reload and diagnostic copy actions', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onReload = vi.fn();
    const onCopyDiagnostics = vi.fn<(report: string) => Promise<boolean>>(async () => true);
    const bootSucceeded = vi.fn();
    window.__INKOS_BOOT_SUCCEEDED__ = bootSucceeded;

    render(
      <ErrorBoundary onReload={onReload} onCopyDiagnostics={onCopyDiagnostics}>
        <ExplodingChild shouldThrow />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('素幅遇到渲染错误')).toBeTruthy();
    expect(screen.getByText('Folven Canvas ran into a render error')).toBeTruthy();
    expect(screen.getByText(/Synthetic canvas render crash/)).toBeTruthy();
    expect(bootSucceeded).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /重新加载 \/ Reload/ }));
    expect(onReload).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /复制诊断信息 \/ Copy Diagnostics/ }));
    await waitFor(() => {
      expect(onCopyDiagnostics).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/已复制诊断信息/)).toBeTruthy();
    });
    expect(onCopyDiagnostics.mock.calls[0]?.[0]).toContain('Synthetic canvas render crash');
    expect(consoleError).toHaveBeenCalled();
  });
});
