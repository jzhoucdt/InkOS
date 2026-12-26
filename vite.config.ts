import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    target: ['es2020', 'chrome83'],
    cssTarget: 'chrome83',
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:8765', changeOrigin: true } },
    watch: {
      ignored: ['**/server/.venv/**', '**/src-tauri/target/**', '**/.venv/**'],
    },
  },
});
