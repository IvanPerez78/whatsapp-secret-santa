import { SantaClient } from './backend/client.mjs'
import { defineConfig } from 'vite'
import { createWhatsAppApi } from './backend/whatsapp.mjs'

const host = '127.0.0.1'
const port = 5173
const api = createWhatsAppApi(`${host}:${port}`, SantaClient)

export default defineConfig({
  root: 'ui',
  server: { host, port, strictPort: true, cors: false },
  plugins: [{
    name: 'local-whatsapp',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/whatsapp', api.handle)
    },
    closeBundle() {
      return api.close()
    }
  }]
})
