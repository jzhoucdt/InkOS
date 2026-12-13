import { useMemo } from 'react';
import { enterWritingLock, exitWritingLock, getGlassTelemetry, recordInkFrame, subscribeGlassTelemetry } from './glassEngine';

export function useInkWritingLock() {
  return useMemo(() => {
    const controller = {
      enterWritingLock,
      recordInkFrame,
      exitWritingLock,
      subscribe: subscribeGlassTelemetry,
      get telemetry() { return getGlassTelemetry(); },
      get isWriting() { return getGlassTelemetry().writing; },
      get proximityActive() { return getGlassTelemetry().proximityActive; },
    };
    return controller;
  }, []);
}
