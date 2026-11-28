/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Backend API origin in production, e.g. https://flowguard-api.onrender.com */
  readonly VITE_API_URL?: string;
  /** Public address of this frontend, encoded in material QR codes. */
  readonly VITE_APP_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** This computer's LAN IPv4 address while running the dev server ('' in a build). */
declare const __LAN_IP__: string;
