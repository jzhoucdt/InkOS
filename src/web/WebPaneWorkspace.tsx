import { ArrowRight, BookmarkPlus, ChevronLeft, ChevronRight, ExternalLink, Globe, Monitor, RotateCw, Scan } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { runtimeAdapter, type WebPaneAction, type WebPaneAnchor, type WebPaneNavigation } from '../runtime/adapter';
import { updateWorkspaceConfig } from '../store/library';
import { captureResourceAnchor, useResourceJump, type ResourcePaneProps } from '../store/resourceAnchors';
import { mountNativePane } from './nativePane';
import { useNativeWebPaneOverlayFrozen } from './nativePaneOverlayFreeze';
import { RegionCapture } from './RegionCapture';
import { parseWebPaneUrl, webPaneEmbedUrl } from './webPaneUrl';
import './webPaneWorkspace.css';

function WebPlayer({ address, title }: { address: WebPaneAnchor; title: string }) {
  const embed = webPaneEmbedUrl(address.url, address.timestampSec);
  const guidance = <div className="web-pane-guide ink-material-l2">
    <Monitor size={15} aria-hidden="true" />
    <span>使用 素幅 桌面版浏览任意学习网站、同步视频时间并截取区域。</span>
  </div>;
  if (!embed) return <div className="web-pane-fallback">
    <Globe size={26} aria-hidden="true" />
    <strong>{new URL(address.url).hostname}</strong>
    <a href={address.url} target="_blank" rel="noopener noreferrer">
      在新标签页中打开 <ExternalLink size={14} aria-hidden="true" />
    </a>
    {guidance}
  </div>;

  return <>
    <iframe title={title} src={embed} referrerPolicy="strict-origin-when-cross-origin"
      sandbox="allow-scripts allow-same-origin allow-presentation"
      allow="encrypted-media; picture-in-picture" />
    {guidance}
  </>;
}

export function WebPaneWorkspace(props: ResourcePaneProps) {
  return <WebPane key={props.resource.id} {...props} />;
}

function WebPane({ workspaceId, paneId, resource, readOnly, getCanvasCenter }: ResourcePaneProps) {
  const host = useRef<HTMLDivElement>(null);
  const native = useRef<ReturnType<typeof mountNativePane> | null>(null);
  const bridge = runtimeAdapter.webPane;
  const savedUrl = parseWebPaneUrl(resource.url ?? '')?.href ?? '';
  const [address, setAddress] = useState<WebPaneAnchor>({ url: savedUrl });
  const [navigation, setNavigation] = useState<WebPaneNavigation>();
  const [draft, setDraft] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [capture, setCapture] = useState<{ anchor: WebPaneAnchor; screenshot: string }>();
  const overlayFrozen = useNativeWebPaneOverlayFrozen();
  const previousUrl = useRef(savedUrl);
  const hasAddress = !!address.url;
  const currentUrl = navigation?.url ?? address.url;
  const locked = busy || !!capture;

  useLayoutEffect(() => {
    if (!bridge || !host.current || !hasAddress) return;
    const child = mountNativePane(bridge, host.current, address.url,
      () => setMessage('无法显示网页，请重新打开标签。'), (state) => {
        if (!/^https?:\/\//i.test(state.url)) return;
        const url = parseWebPaneUrl(state.url);
        if (url) setNavigation({ ...state, url: url.href });
      });
    native.current = child;
    child.freeze(overlayFrozen || !!capture);
    return () => {
      native.current = null;
      child.dispose();
    };
  }, [bridge, resource.id, hasAddress]);

  useEffect(() => {
    native.current?.freeze(overlayFrozen || !!capture);
  }, [overlayFrozen, capture]);

  function endCapture() {
    setCapture(undefined);
  }

  async function navigate(next: WebPaneAnchor, source: 'jump' | 'manual' | 'sync') {
    const url = parseWebPaneUrl(next.url)?.href;
    if (!url) {
      setMessage('请输入有效的公开 HTTP 或 HTTPS 网址。');
      return;
    }
    setMessage('');
    endCapture();
    const child = native.current;
    try {
      const destination = { ...next, url };
      if (child) {
        if (source === 'jump') await child.seek(destination);
        else await child.navigate(url);
        if (native.current !== child) return;
      }
      setAddress(destination);
      setDraft((current) => current === draft ? null : current);
      if (source === 'manual' && !readOnly && url !== savedUrl) {
        previousUrl.current = url;
        await updateWorkspaceConfig(workspaceId, (config) => ({
          ...config, resources: config.resources.map((entry) => entry.id === resource.id ? { ...entry, url } : entry),
        }), { recordHistory: true });
      }
    } catch {
      setMessage('无法打开或保存该网址，请重试。');
    }
  }

  async function control(action: WebPaneAction | 'external') {
    const child = native.current;
    if (!child || locked) return;
    setMessage('');
    try {
      if (action === 'external') {
        setBusy(true);
        await child.openExternal();
        return;
      }
      setDraft(null);
      await child.control(action);
    } catch {
      if (child === native.current) {
        setMessage(action === 'external' ? '无法在系统浏览器中打开当前网页。' : '网页导航失败，请重试。');
      }
    } finally {
      if (action === 'external') setBusy(false);
    }
  }

  useEffect(() => {
    if (previousUrl.current === savedUrl) return;
    previousUrl.current = savedUrl;
    void navigate({ url: savedUrl }, 'sync');
  }, [savedUrl]);

  useResourceJump(workspaceId, paneId, resource.id, (anchor) => {
    if (anchor.kind !== 'web-anchor') return;
    const { url = savedUrl, timestampSec, scrollY } = anchor;
    void navigate({ url, timestampSec, scrollY }, 'jump');
  });

  async function bookmark(withScreenshot: boolean) {
    const child = native.current;
    if (!child || readOnly || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const { url, timestampSec, scrollY } = await child.getAnchor();
      if (!parseWebPaneUrl(url)) throw new Error('Invalid address');
      const anchor = { url, timestampSec: timestampSec ?? undefined, scrollY: scrollY ?? undefined };
      if (withScreenshot) {
        // The native view covers DOM overlays. Freeze its visible pixels, then
        // crop the selection locally without accessing page or player sources.
        const screenshot = await child.capture();
        if (child !== native.current) return;
        if (!screenshot.startsWith('data:image/png;base64,')) throw new Error('Invalid screenshot');
        child.freeze(true);
        setCapture({ anchor, screenshot });
      } else {
        await captureResourceAnchor(workspaceId, resource, { kind: 'web-anchor', ...anchor }, undefined, getCanvasCenter);
      }
    } catch {
      setMessage(withScreenshot ? '无法截取当前页面。' : '无法保存当前位置。');
    } finally {
      setBusy(false);
    }
  }

  return <section className="web-pane-workspace" aria-label="学习网页">
    <form className="web-pane-bar ink-material-l2" onSubmit={(event) => {
      event.preventDefault();
      void navigate({ url: draft ?? currentUrl }, 'manual');
    }}>
      {bridge ? <>
        <button type="button" title="后退" aria-label="后退" disabled={locked || !navigation || navigation.canGoBack === false}
          onClick={() => void control('back')}><ChevronLeft size={17} /></button>
        <button type="button" title="前进" aria-label="前进" disabled={locked || !navigation || navigation.canGoForward === false}
          onClick={() => void control('forward')}><ChevronRight size={17} /></button>
        <button type="button" title="刷新" aria-label="刷新" disabled={locked || !hasAddress}
          onClick={() => void control('reload')}><RotateCw size={15} /></button>
      </> : <Globe size={15} aria-hidden="true" />}
      <input aria-label="网页地址" inputMode="url" spellCheck={false} value={draft ?? currentUrl} disabled={locked}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setDraft(null);
            setMessage('');
          }
        }}
        onChange={(event) => setDraft(event.target.value)} onFocus={(event) => event.target.select()} />
      <button type="submit" title="前往" aria-label="前往" disabled={locked}><ArrowRight size={16} /></button>
      {bridge && <button type="button" title="在系统浏览器中打开" aria-label="在系统浏览器中打开"
        disabled={locked || !hasAddress} onClick={() => void control('external')}><ExternalLink size={16} /></button>}
      {bridge && !readOnly && <>
        <button type="button" title="将当前位置链接到画布" aria-label="将当前位置链接到画布"
          disabled={locked || !hasAddress} onClick={() => void bookmark(false)}><BookmarkPlus size={17} /></button>
        <button type="button" title="截取区域到画布" aria-label="截取区域到画布"
          disabled={locked || !hasAddress} onClick={() => void bookmark(true)}><Scan size={17} /></button>
      </>}
    </form>
    {message && <div className="web-pane-message" role="alert">{message}</div>}
    <div className="web-pane-host" data-native={!!bridge || undefined} ref={host}>
      {!hasAddress && <p>请输入公开的网页地址。</p>}
      {!bridge && hasAddress && <WebPlayer address={address} title={resource.label} />}
      {capture && <RegionCapture screenshot={capture.screenshot} onCancel={endCapture}
        onSave={(blob) => captureResourceAnchor(workspaceId, resource, { kind: 'web-anchor', ...capture.anchor }, blob, getCanvasCenter)} />}
    </div>
  </section>;
}
