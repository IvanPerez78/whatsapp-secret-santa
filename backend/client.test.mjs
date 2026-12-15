import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { SantaClient } from './client.mjs'

const frame = { parentFrame: () => null, url: () => 'https://web.whatsapp.com/' }

function setup(evaluate) {
  const client = new SantaClient()
  client.pupPage = Object.assign(new EventEmitter(), { evaluate })
  client._registerFramenavigatedHandler()
  return client
}

test('logout does not evaluate the closing page', () => {
  let evaluated = false
  const client = setup(() => { evaluated = true })
  let reason
  client.on('disconnected', value => { reason = value })
  client.pupPage.emit('framenavigated', { ...frame, url: () => '?post_logout=1' })
  assert.equal(reason, 'LOGOUT')
  assert.equal(evaluated, false)
})

test('a destroyed execution context signals failure without crashing the server', async () => {
  const client = setup(async () => { throw new Error('Execution context was destroyed') })
  const failed = once(client, 'auth_failure')
  client.pupPage.emit('framenavigated', frame)
  await failed
})

test('a newer navigation supersedes an interrupted one', async () => {
  const first = Promise.withResolvers()
  const client = setup(() => first.promise)
  let failures = 0
  let injections = 0
  client.on('auth_failure', () => failures++)
  client.inject = async () => { injections++ }
  client.pupPage.emit('framenavigated', frame)
  client.pupPage.evaluate = async () => false
  client.pupPage.emit('framenavigated', frame)
  first.reject(new Error('Execution context was destroyed'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failures, 0)
  assert.equal(injections, 1)
})
