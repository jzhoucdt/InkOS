import { createRoot } from 'react-dom/client';
import 'katex/dist/katex.min.css';
import './index.css';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LiquidGlassDefs } from './ui/glass/LiquidGlassDefs';
import { GlassLabPage } from './ui/glass/GlassLabPage';
import { notifyBootSucceeded, showBootError } from './runtime/bootGuard';
import { installDesktopDiagnostics } from './runtime/desktopDiagnostics';

const root = document.getElementById('root');

const glassLab = import.meta.env.DEV && new URLSearchParams(window.location.search).get('glass-lab') === '1';

if (import.meta.env.VITE_INKOS_DIAGNOSTICS === '1') installDesktopDiagnostics();

if (!root) {
  showBootError(new Error('Missing #root mount element'));
} else {
  try {
    createRoot(root).render(
      <ErrorBoundary>
        <LiquidGlassDefs />
        {glassLab ? <GlassLabPage /> : <App />}
      </ErrorBoundary>,
    );
    notifyBootSucceeded();
  } catch (error) {
    showBootError(error);
  }
}
