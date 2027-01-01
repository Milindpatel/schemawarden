import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const api = process.env.SCHEMAWARDEN_URL ?? 'http://localhost:8081';
const apiPaths = ['/subjects', '/schemas', '/compatibility', '/config', '/events', '/meta', '/healthz'];

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: '/ui/',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: { proxy: Object.fromEntries(apiPaths.map((p) => [p, api])) },
});
