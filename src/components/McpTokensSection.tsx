import { useEffect, useMemo, useState } from 'react';
import { createSyncClient, normalizeSyncUrl } from '../services/syncService';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';

type McpTokenSummary = {
  tokenHash: string;
  scope: string;
  issuedAt: number;
  expiresAt: number | null;
};

type McpCreatedToken = McpTokenSummary & { token: string };

export function McpTokensSection({ serverUrl, authToken, accountId }: {
  serverUrl: string;
  authToken: string;
  accountId?: string;
}) {
  const client = useMemo(() => createSyncClient({ serverUrl, authToken, accountId }), [serverUrl, authToken, accountId]);
  const endpoint = `${normalizeSyncUrl(serverUrl)}/mcp`;
  const [tokens, setTokens] = useState<McpTokenSummary[]>([]);
  const [scope, setScope] = useState<'read' | 'read,write'>('read');
  const [expiry, setExpiry] = useState<'30' | '90' | 'never'>('30');
  const [created, setCreated] = useState<McpCreatedToken>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  async function refresh() {
    try {
      const result = await client.listMcpTokens();
      setTokens(result.tokens);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法读取 MCP 令牌');
    }
  }

  useEffect(() => { void refresh(); }, [client]);

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setStatus(`${label}已复制`);
    } catch {
      setError('复制失败，请检查浏览器剪贴板权限');
    }
  }

  async function createToken() {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const expiresAt = expiry === 'never' ? undefined
        : Math.floor(Date.now() / 1000) + Number(expiry) * 24 * 60 * 60;
      const result = await client.createMcpToken({ scope, expiresAt });
      setCreated(result);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '创建 MCP 令牌失败');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(tokenHash: string) {
    setBusy(true);
    setError('');
    try {
      await client.revokeMcpToken(tokenHash);
      await refresh();
      setStatus('令牌已撤销');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '撤销 MCP 令牌失败');
    } finally {
      setBusy(false);
    }
  }

  return <section className="ink-settings-section" aria-labelledby="mcp-tokens-title">
    <div className="apple-group-caption settings-group-caption">
      <div><h3 id="mcp-tokens-title">MCP 访问令牌</h3><p className="apple-row-desc">为 AI 客户端创建可撤销的访问凭据。</p></div>
    </div>
    <div className="apple-inset-card space-y-3">
      <div className="apple-row settings-control-row">
        <div className="min-w-0"><div className="apple-row-title">Streamable HTTP 端点</div><div className="apple-row-desc font-mono break-all">{endpoint}</div></div>
        <LiquidPillButton size="sm" onClick={() => void copy(endpoint, '端点')}>复制端点</LiquidPillButton>
      </div>
      <div className="apple-row settings-control-row">
        <div className="min-w-0 grid gap-2 sm:grid-cols-2">
          <label className="grid gap-1 text-xs text-[var(--ink-text-muted)]">令牌权限
            <select className="ink-glass-input" value={scope} onChange={(event) => setScope(event.currentTarget.value as typeof scope)}>
              <option value="read">只读 (read)</option>
              <option value="read,write">读写 · 独立 AI 批注层 (read,write)</option>
            </select>
          </label>
          <label className="grid gap-1 text-xs text-[var(--ink-text-muted)]">有效期
            <select className="ink-glass-input" value={expiry} onChange={(event) => setExpiry(event.currentTarget.value as typeof expiry)}>
              <option value="30">30 天</option><option value="90">90 天</option><option value="never">永不过期</option>
            </select>
          </label>
        </div>
        <LiquidPillButton size="sm" variant="prominent" disabled={busy} onClick={() => void createToken()}>创建 MCP 令牌</LiquidPillButton>
      </div>
      {created && <div className="rounded-2xl border border-[var(--ink-border)] bg-[var(--ink-subtle)] p-3" role="status">
        <div className="mb-2 text-sm font-medium">此令牌仅显示一次，请立即复制到你的 AI 客户端。</div>
        <code className="block break-all rounded-lg bg-black/5 p-2 font-mono text-xs dark:bg-white/5">{created.token}</code>
        <div className="mt-2 flex flex-wrap gap-2">
          <LiquidPillButton size="sm" onClick={() => void copy(created.token, '令牌')}>复制令牌</LiquidPillButton>
          <LiquidPillButton size="sm" onClick={() => setCreated(undefined)}>关闭</LiquidPillButton>
        </div>
      </div>}
      <div>
        <h4 className="apple-row-title mb-2">已签发令牌列表</h4>
        {tokens.length ? <ul className="divide-y divide-[var(--ink-border)]">{tokens.map((token) => <li key={token.tokenHash} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
          <div className="min-w-0">
            <code className="font-mono">{token.tokenHash.slice(0, 12)}…</code>
            <span className="ml-2 rounded-full bg-[var(--ink-subtle)] px-2 py-0.5">{token.scope}</span>
            <div className="mt-1 text-[var(--ink-text-muted)]">签发于 {new Date(token.issuedAt * 1000).toLocaleString()} · {token.expiresAt ? `到期于 ${new Date(token.expiresAt * 1000).toLocaleString()}` : '永不过期'}</div>
          </div>
          <LiquidPillButton size="sm" disabled={busy} onClick={() => void revoke(token.tokenHash)}>撤销</LiquidPillButton>
        </li>)}</ul> : <p className="apple-row-desc">暂无已签发令牌</p>}
      </div>
      {status && <p className="apple-row-desc" role="status">{status}</p>}
      {error && <p className="settings-feedback text-red-600 dark:text-red-400" role="alert">{error}</p>}
    </div>
  </section>;
}
