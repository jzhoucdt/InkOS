import { useEffect } from 'react';
import { detectDefaultTier, installCursorLight, installGlassMotionListeners, installKeyboardFocusGuard, mountRefractionFilters, setOpticalTier } from './glassEngine';

let mounted = false;
export function LiquidGlassDefs() {
  useEffect(() => {
    if (!mounted) {
      mounted = true;
      mountRefractionFilters();
      setOpticalTier(detectDefaultTier(), { source: 'default' });
    }
    const removeKeyboardGuard = installKeyboardFocusGuard();
    const removeCursorLight = installCursorLight();
    const removeMotionListeners = installGlassMotionListeners();
    return () => {
      removeKeyboardGuard();
      removeCursorLight();
      removeMotionListeners();
      mounted = false;
    };
  }, []);
  return <svg id="lg-svg-defs" aria-hidden="true" style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden' }} />;
}
