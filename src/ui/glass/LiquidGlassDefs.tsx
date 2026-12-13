import { useEffect } from 'react';
import { detectDefaultTier, installCursorLight, installKeyboardFocusGuard, mountRefractionFilters, setOpticalTier } from './glassEngine';

let mounted = false;
export function LiquidGlassDefs() {
  useEffect(() => {
    if (!mounted) {
      mounted = true;
      mountRefractionFilters();
      setOpticalTier(detectDefaultTier());
    }
    const removeKeyboardGuard = installKeyboardFocusGuard();
    const removeCursorLight = installCursorLight();
    return () => {
      removeKeyboardGuard();
      removeCursorLight();
      mounted = false;
    };
  }, []);
  return <svg id="lg-svg-defs" aria-hidden="true" style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden' }} />;
}
