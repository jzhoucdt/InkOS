import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { legacyCssCompat } from './vite.cssCompat';

export default defineConfig({
  plugins: [react(), tailwindcss(), legacyCssCompat()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:8765', changeOrigin: true } },
    watch: {
      ignored: ['**/server/.venv/**', '**/src-tauri/target/**', '**/.venv/**'],
    },
  },
});
