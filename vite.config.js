import base44 from "@base44/vite-plugin"
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const launchAlias = (() => {
  try { require.resolve('@bullpad/pump-sdk'); return {} }
  catch { return { '@bullpad/pump-sdk': fileURLToPath(new URL('./src/lib/solLaunchUnavailable.js', import.meta.url)) } }
})()

// https://vite.dev/config/
export default defineConfig({
  resolve: { alias: launchAlias },
  plugins: [
    base44({
      // Support for legacy code that imports the base44 SDK with @/integrations, @/entities, etc.
      // can be removed if the code has been updated to use the new SDK imports from @base44/sdk
      legacySDKImports: process.env.BASE44_LEGACY_SDK_IMPORTS === 'true',
      hmrNotifier: true,
      navigationNotifier: true,
      analyticsTracker: true,
      visualEditAgent: true
    }),
    react(),
  ]
});