import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Only for local development. In production a web server or ingress must send
// /api to the gateway and everything else to the built files in dist/.
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: true, proxy: { '/api': process.env.GATEWAY_URL || 'http://127.0.0.1:8000' } },
});
