import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In Docker the gateway (nginx) serves the build. For `npm run dev`, proxy API calls to the running gateway.
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': 'http://localhost:8080' } },
});
