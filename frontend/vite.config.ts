import os from 'node:os';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * This computer's address on the local network (Wi-Fi / LAN), so a material QR
 * code made on localhost opens on a phone on the same network.
 */
function lanIp(): string {
  const addresses = Object.values(os.networkInterfaces())
    .flat()
    .filter((a): a is os.NetworkInterfaceInfo => !!a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
  // Prefer the usual home / office ranges over VPN or virtual adapters.
  return addresses.find((ip) => /^192\.168\./.test(ip))
    ?? addresses.find((ip) => /^10\./.test(ip))
    ?? addresses.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip))
    ?? addresses[0]
    ?? '';
}

export default defineConfig(({ command }) => ({
  plugins: [react()],
  define: {
    __LAN_IP__: JSON.stringify(command === 'serve' ? lanIp() : ''),
  },
  server: {
    port: 5173,
    // Listen on the LAN too, so a phone can open scanned QR codes.
    host: true,
    // Proxy API calls to the backend during development.
    proxy: {
      '/api': 'http://localhost:4000',
    },
  },
  preview: {
    host: true,
  },
}));
