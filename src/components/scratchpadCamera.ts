import type { ScratchpadCamera } from '../types/ink';

export const defaultScratchpadCamera: ScratchpadCamera = { x: 0, y: 0, zoom: 1 };

export function createScratchpadCameraMemory() {
  let preferredZoom = defaultScratchpadCamera.zoom;
  return {
    cameraFor(saved?: ScratchpadCamera): ScratchpadCamera {
      return saved ?? { x: 0, y: 0, zoom: preferredZoom };
    },
    view(camera: ScratchpadCamera) {
      preferredZoom = camera.zoom;
    },
  };
}

export type ScratchpadCameraMemory = ReturnType<typeof createScratchpadCameraMemory>;
