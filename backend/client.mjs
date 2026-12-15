import whatsapp from 'whatsapp-web.js'

// In whatsapp-web.js 1.34.8 the navigation callback awaits page.evaluate
// even after LOGOUT. Our disconnected listener closes that very page.
// Keep navigation errors local to this client instead of crashing Vite.
export class SantaClient extends whatsapp.Client {
  _registerFramenavigatedHandler() {
    if (this._framenavigatedRegistered) return
    this._framenavigatedRegistered = true
    const page = this.pupPage
    let navigation = 0
    page.on('framenavigated', async frame => {
      if (frame.parentFrame() !== null || !this._framenavigatedRegistered) return
      const current = ++navigation
      if (this.lastLoggedOut || frame.url().includes('post_logout=1')) {
        this.emit('disconnected', 'LOGOUT')
        return
      }
      try {
        const injected = await page.evaluate(() => typeof window.WWebJS !== 'undefined')
        if (!injected && current === navigation && this._framenavigatedRegistered) {
          await this.inject()
        }
      } catch (error) {
        // An intervening navigation owns the new execution context.
        if (current !== navigation || !this._framenavigatedRegistered) return
        console.error('WhatsApp navigation failed', error?.name || 'initialization error')
        this.emit('auth_failure')
      }
    })
  }
}
