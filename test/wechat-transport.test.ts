import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  WECHAT_TRANSPORT_MANIFEST,
  WeChatTransportPlugin,
  buildWeChatInboundEvent,
  createWeChatSendPayload,
  resolveWeChatAccountConfig,
} from '../src/wechat-transport.js'

const runtimeConfig = {
  enabled: true,
  config: {
    accountExternalId: 'wx-bot-1',
  },
  secrets: {
    token: 'wechat-token',
  },
}

describe('WeChat transport contract', () => {
  it('advertises one account in phase 1', () => {
    assert.equal(WECHAT_TRANSPORT_MANIFEST.id, 'wechat')
    assert.equal(WECHAT_TRANSPORT_MANIFEST.contributes?.settings?.supportsMultipleAccounts, false)
  })

  it('resolves the QR-login token and account id', () => {
    const account = resolveWeChatAccountConfig('default', runtimeConfig)

    assert.equal(account.accountId, 'default')
    assert.equal(account.accountExternalId, 'wx-bot-1')
    assert.equal(account.token, 'wechat-token')
  })

  it('maps iLink updates into PiAgent inbound events and keeps platform ids explicit', () => {
    const event = buildWeChatInboundEvent({
      accountId: 'default',
      accountExternalId: 'wx-bot-1',
      message: {
        message_id: 'm-1',
        from_user_id: 'wx-user-1',
        to_user_id: 'wx-bot-1',
        context_token: 'ctx-1',
        item_list: [{ type: 1, text_item: { text: 'hello' } }],
      },
    })

    assert.ok(event)
    assert.equal(event.transportId, 'wechat')
    assert.equal(event.accountId, 'default')
    assert.equal(event.chat.id, 'wx-user-1')
    assert.equal(event.chat.kind, 'dm')
    assert.equal(event.sender.id, 'wx-user-1')
    assert.equal(event.message.id, 'm-1')
    assert.equal(event.message.text, 'hello')
    assert.equal((event.platform.raw as { context_token?: string }).context_token, 'ctx-1')
  })

  it('builds iLink send payload with context token', () => {
    const payload = createWeChatSendPayload({
      toUserId: 'wx-user-1',
      text: 'hello',
      contextToken: 'ctx-1',
      clientId: 'client-1',
    })

    assert.equal(payload.msg.to_user_id, 'wx-user-1')
    assert.equal(payload.msg.client_id, 'client-1')
    assert.equal(payload.msg.context_token, 'ctx-1')
    assert.equal(payload.msg.item_list[0]?.text_item.text, 'hello')
  })

  it('sends text through iLink and retries without expired context token', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init })
      const body = JSON.parse(String(init?.body))
      if (body.msg.context_token) {
        return new Response(JSON.stringify({ errcode: -14, errmsg: 'expired' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ errcode: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const plugin = new WeChatTransportPlugin({
      fetchImpl,
      resolveAccountConfig: () => runtimeConfig,
      startPolling: false,
    })

    await plugin.connect('default')
    plugin.rememberContextTokenForTest('wx-user-1', 'ctx-1')
    await plugin.send({
      deliveryId: 'cmd-1',
      conversationId: 'conv-1',
      bindingId: 'binding-1',
      transportId: 'wechat',
      accountId: 'default',
      audience: {
        kind: 'user',
        externalChatId: 'wx-user-1',
        externalUserId: 'wx-user-1',
      },
      payload: { kind: 'text', text: 'hello' },
      policy: {
        preferThread: false,
        splitLongText: true,
        allowCardFallback: true,
      },
    })

    assert.equal(calls.length, 2)
    assert.equal(calls.every((call) => call.url.endsWith('/ilink/bot/sendmessage')), true)
    assert.equal(JSON.parse(String(calls[0]?.init?.body)).msg.context_token, 'ctx-1')
    assert.equal(JSON.parse(String(calls[1]?.init?.body)).msg.context_token, undefined)
  })

  it('lists only WeChat platform targets when a query is provided', () => {
    const plugin = new WeChatTransportPlugin()
    const targets = plugin.listTargets({
      accountId: 'default',
      query: 'wx-user-1',
    })

    assert.deepEqual(targets.map((target) => target.externalUserId), ['wx-user-1'])
    assert.equal(targets[0]?.description?.includes('Internal route ids'), true)
  })
})
