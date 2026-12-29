import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'url';
import { resolve } from 'path';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, '');
  const extraHosts = (env.VITE_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  // Loopback stays allowed; tunnels must be opted in explicitly via VITE_ALLOWED_HOSTS.
  const allowedHosts = Array.from(new Set(['localhost', '127.0.0.1', ...extraHosts]));
  const daemonTarget = env.VITE_DAEMON_PROXY_TARGET || 'http://localhost:3001';

  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@bunqsy/shared': resolve(__dirname, '../shared/src/index.ts'),
      },
    },
    server: {
      host: env.VITE_DEV_HOST || '127.0.0.1',
      port: 5173,
      allowedHosts,
      proxy: {
        '/api': {
          target: daemonTarget,
          changeOrigin: true,
        },
        '/ws': {
          target: daemonTarget.replace(/^http/, 'ws'),
          ws: true,
        },
      },
    },
  };
});
