import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: resolve(__dirname, 'src/mobile'),
  base: '/',
  plugins: [react()],
  build: {
    outDir: resolve(__dirname, 'plugin/dist/mobile-ui'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
  },
});
