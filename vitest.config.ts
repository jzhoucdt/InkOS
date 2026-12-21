import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { environment: 'node', maxWorkers: 4, setupFiles: ['./src/test/vitestSetup.ts'], css: { include: [/\.css\?raw$/] } },
});
