import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { offlineDataPlugin } from './scripts/offline/offlineDataPlugin';

export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === 'offline' ? [offlineDataPlugin('market-data.local')] : [])],
  server: {
    port: 5173,
    host: '127.0.0.1',
  },
}));
