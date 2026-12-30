import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'public/ui-dist',
    lib: { entry: 'frontend.tsx', formats: ['iife'], name: 'OfficeUI', fileName: () => 'office.js' },
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
});
