import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { TransportConnectError } from './piagent-types.js'
import type {
  ImDeliveryCommand,
  ImDeliveryPayload,
  ImDeliveryResult,
  ImPluginDiagnostics,
  ImSessionScope,
  ImTransportCapabilities,
  ImTransportInboundEvent,
  PluginLogger,
  PluginManifest,
  TransportPluginAccountRuntimeConfig,
  TransportPluginAccountSetupEvent,
  TransportPluginAccountSetupEventState,
  TransportPluginAccountSetupStartInput,
  TransportPluginAccountSetupStartResult,
  ImTransportPlugin,
  TransportTargetEntry,
  TransportTargetListQuery,
} from './piagent-types.js'

export const WECHAT_TRANSPORT_ID = 'wechat'
export const ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const ILINK_APP_ID = 'bot'
export const CHANNEL_VERSION = '2.2.0'
export const ILINK_APP_CLIENT_VERSION = (2 << 16) | (2 << 8) | 0
export const EP_GET_UPDATES = 'ilink/bot/getupdates'
export const EP_SEND_MESSAGE = 'ilink/bot/sendmessage'
export const EP_GET_BOT_QR = 'ilink/bot/get_bot_qrcode'
export const EP_GET_QR_STATUS = 'ilink/bot/get_qrcode_status'
export const SESSION_EXPIRED_ERRCODE = -14
export const WECHAT_MAX_TEXT_LENGTH = 3500

const ITEM_TEXT = 1
const MSG_TYPE_BOT = 2
const MSG_STATE_FINISH = 2
const LONG_POLL_TIMEOUT_MS = 35_000
const QR_SETUP_METHOD_ID = 'wechat_qr_login'
const MANUAL_SETUP_METHOD_ID = 'manual_ilink_config'
const QR_SETUP_TIMEOUT_MS = 2 * 60 * 1000

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type WeChatAccountConfig = {
  accountId: string
  accountExternalId: string
  token: string
  baseUrl: string
  allowedUserIds: Set<string> | null
  allowedGroupIds: Set<string> | null
  groupPolicy: 'disabled' | 'allowlist' | 'all'
  includeSelfMessages: boolean
}

export type WeChatTransportOptions = {
  logger?: PluginLogger
  fetchImpl?: FetchLike
  startPolling?: boolean
  startSetupPolling?: boolean
  pollIntervalMs?: number
  setupPollIntervalMs?: number
  setupTimeoutMs?: number
  resolveAccountConfig?: (
    accountId: string
  ) => WeChatAccountConfig | TransportPluginAccountRuntimeConfig | null
}

type ConnectedWeChatAccount = {
  config: WeChatAccountConfig
  abortController: AbortController
  syncBuf: string
  recentMessageIds: Map<string, number>
}

type WeChatQrSetupSession = {
  sessionId: string
  accountId: string
  methodId: string
  qrcode: string
  baseUrl: string
  expiresAtMs: number
  abortController: AbortController
}

export type WeChatIlinkMessage = {
  message_id?: string
  msg_id?: string
  client_id?: string
  from_user_id?: string
  to_user_id?: string
  room_id?: string
  chat_room_id?: string
  msg_type?: number
  context_token?: string
  item_list?: Array<{
    type?: number
    text_item?: {
      text?: string
    }
    [key: string]: unknown
  }>
  [key: string]: unknown
}

export type WeChatQrLoginResult = {
  accountExternalId: string
  token: string
  baseUrl: string
  userId?: string | null
}

export type WeChatSendPayload = {
  msg: {
    from_user_id: string
    to_user_id: string
    client_id: string
    message_type: number
    message_state: number
    item_list: Array<{
      type: number
      text_item: {
        text: string
      }
    }>
    context_token?: string
  }
}

export const WECHAT_TRANSPORT_MANIFEST: PluginManifest = {
  id: WECHAT_TRANSPORT_ID,
  kind: 'transport',
  apiVersion: '1',
  version: '0.1.0',
  entry: './dist/index.mjs',
  displayName: 'WeChat',
  description: 'WeChat iLink Bot API transport with QR login or manual iLink configuration.',
  permissions: {
    network: ['ilinkai.weixin.qq.com'],
  },
  contributes: {
    transport: {},
    settings: {
      scope: 'transport_account',
      supportsMultipleAccounts: false,
      setupMethods: [
        {
          id: QR_SETUP_METHOD_ID,
          kind: 'qr',
          label: 'Scan QR code',
          description: 'Use WeChat to scan an iLink QR code and let the plugin fill bot credentials.',
          recommended: true,
          outputConfigKeys: ['accountExternalId', 'baseUrl', 'userId'],
          outputSecretKeys: ['token'],
        },
        {
          id: MANUAL_SETUP_METHOD_ID,
          kind: 'form',
          label: 'Manual iLink configuration',
          fields: ['accountExternalId', 'token', 'baseUrl', 'allowedUserIds', 'groupPolicy', 'allowedGroupIds'],
        },
      ],
      fields: [
        {
          key: 'accountExternalId',
          type: 'text',
          label: 'iLink Bot ID',
          required: true,
          description: 'The ilink_bot_id returned by QR login or pnpm run login.',
        },
        {
          key: 'token',
          type: 'secret',
          label: 'iLink Bot Token',
          required: true,
          description: 'The bot_token returned by QR login or pnpm run login.',
        },
        {
          key: 'baseUrl',
          type: 'text',
          label: 'iLink Base URL',
          defaultValue: ILINK_BASE_URL,
        },
        {
          key: 'allowedUserIds',
          type: 'text',
          label: 'Allowed user IDs',
          description: 'Comma-separated WeChat user IDs. Leave empty to allow all DMs.',
        },
        {
          key: 'groupPolicy',
          type: 'select',
          label: 'Group policy',
          defaultValue: 'disabled',
          options: [
            { value: 'disabled', label: 'Disabled' },
            { value: 'allowlist', label: 'Allowlist' },
            { value: 'all', label: 'All groups' },
          ],
        },
        {
          key: 'allowedGroupIds',
          type: 'text',
          label: 'Allowed group IDs',
          description: 'Comma-separated group IDs when group policy is allowlist.',
        },
      ],
    },
  },
}

const noopLogger: PluginLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

export function resolveWeChatAccountConfig(
  accountId: string,
  runtimeConfig: TransportPluginAccountRuntimeConfig | WeChatAccountConfig | null | undefined
): WeChatAccountConfig {
  if (isWeChatAccountConfig(runtimeConfig)) {
    return runtimeConfig
  }

  const config = runtimeConfig?.config ?? {}
  const secrets = runtimeConfig?.secrets ?? {}
  const accountExternalId =
    readString(config.accountExternalId) ??
    readString(config.ilinkBotId) ??
    readString(process.env.WECHAT_ILINK_BOT_ID)
  const token =
    readString(secrets.token) ??
    readString(config.token) ??
    readString(process.env.WECHAT_ILINK_BOT_TOKEN)
  const groupPolicy = parseGroupPolicy(readString(config.groupPolicy))

  return {
    accountId,
    accountExternalId: accountExternalId ?? '',
    token: token ?? '',
    baseUrl: trimTrailingSlash(readString(config.baseUrl) ?? readString(process.env.WECHAT_ILINK_BASE_URL) ?? ILINK_BASE_URL),
    allowedUserIds: parseCsvSet(readString(config.allowedUserIds)),
    allowedGroupIds: parseCsvSet(readString(config.allowedGroupIds)),
    groupPolicy,
    includeSelfMessages: readBoolean(config.includeSelfMessages) ?? false,
  }
}

export function buildWeChatInboundEvent(input: {
  accountId: string
  accountExternalId: string
  message: WeChatIlinkMessage
  allowedUserIds?: Set<string> | null
  allowedGroupIds?: Set<string> | null
  groupPolicy?: 'disabled' | 'allowlist' | 'all'
  includeSelfMessages?: boolean
}): ImTransportInboundEvent | null {
  const senderId = readString(input.message.from_user_id)
  if (!senderId) {
    return null
  }
  if (!input.includeSelfMessages && senderId === input.accountExternalId) {
    return null
  }

  const chat = guessWeChatChat(input.message, input.accountExternalId)
  if (chat.kind === 'group') {
    if ((input.groupPolicy ?? 'disabled') === 'disabled') {
      return null
    }
    if ((input.groupPolicy ?? 'disabled') === 'allowlist' && !input.allowedGroupIds?.has(chat.id)) {
      return null
    }
  } else if (input.allowedUserIds && !input.allowedUserIds.has(senderId)) {
    return null
  }

  const text = extractWeChatText(input.message.item_list)
  if (!text) {
    return null
  }

  const messageId =
    readString(input.message.message_id) ??
    readString(input.message.msg_id) ??
    readString(input.message.client_id) ??
    randomUUID()

  return {
    id: `${WECHAT_TRANSPORT_ID}:${input.accountId}:${messageId}`,
    transportId: WECHAT_TRANSPORT_ID,
    accountId: input.accountId,
    receivedAt: new Date().toISOString(),
    platform: {
      raw: input.message,
    },
    chat: {
      id: chat.id,
      kind: chat.kind,
      title: chat.kind === 'group' ? chat.id : null,
    },
    sender: {
      id: senderId,
      displayName: senderId,
    },
    message: {
      id: messageId,
      type: 'text',
      text,
      raw: input.message,
    },
    routingHint: {
      scope: chat.kind === 'group' ? ('group_per_member' satisfies ImSessionScope) : ('dm' satisfies ImSessionScope),
    },
  }
}

export function createWeChatSendPayload(input: {
  toUserId: string
  text: string
  contextToken?: string | null
  clientId?: string
}): WeChatSendPayload {
  const msg: WeChatSendPayload['msg'] = {
    from_user_id: '',
    to_user_id: input.toUserId,
    client_id: input.clientId ?? randomUUID(),
    message_type: MSG_TYPE_BOT,
    message_state: MSG_STATE_FINISH,
    item_list: [
      {
        type: ITEM_TEXT,
        text_item: {
          text: input.text,
        },
      },
    ],
  }
  if (input.contextToken) {
    msg.context_token = input.contextToken
  }
  return { msg }
}

export class WeChatTransportPlugin implements ImTransportPlugin {
  readonly metadata = {
    id: WECHAT_TRANSPORT_ID,
    displayName: 'WeChat',
    version: '0.1.0',
    protocolVersion: 2 as const,
    platformKind: 'generic' as const,
  }

  private readonly logger: PluginLogger
  private readonly fetchImpl: FetchLike
  private readonly startPolling: boolean
  private readonly startSetupPolling: boolean
  private readonly pollIntervalMs: number
  private readonly setupPollIntervalMs: number
  private readonly setupTimeoutMs: number
  private readonly resolveConfig?: WeChatTransportOptions['resolveAccountConfig']
  private readonly accounts = new Map<string, ConnectedWeChatAccount>()
  private readonly inboundHandlers = new Set<(event: ImTransportInboundEvent) => Promise<void> | void>()
  private readonly setupHandlers = new Set<(event: TransportPluginAccountSetupEvent) => Promise<void> | void>()
  private readonly setupSessions = new Map<string, WeChatQrSetupSession>()
  private readonly contextTokens = new Map<string, string>()

  constructor(options: WeChatTransportOptions = {}) {
    this.logger = options.logger ?? noopLogger
    this.fetchImpl = options.fetchImpl ?? fetch
    this.startPolling = options.startPolling ?? true
    this.startSetupPolling = options.startSetupPolling ?? true
    this.pollIntervalMs = options.pollIntervalMs ?? 1000
    this.setupPollIntervalMs = options.setupPollIntervalMs ?? 1500
    this.setupTimeoutMs = options.setupTimeoutMs ?? QR_SETUP_TIMEOUT_MS
    this.resolveConfig = options.resolveAccountConfig
  }

  getCapabilities(): ImTransportCapabilities {
    return {
      canEditMessage: false,
      canStreamByEdit: false,
      canRenderButtons: false,
      canRenderRichCards: false,
      canReplyInThread: false,
      canUploadImage: false,
      canUploadFile: false,
      canCollectStructuredForm: false,
      canQuoteReply: true,
      canMentionUsers: false,
      canReceiveCardCallbacks: false,
      maxTextLength: WECHAT_MAX_TEXT_LENGTH,
      supportedInboundMessageTypes: ['text'],
      supportedOutboundPayloadTypes: ['text', 'markdown'],
    }
  }

  async getDiagnostics(accountId: string): Promise<ImPluginDiagnostics> {
    const observedAt = new Date().toISOString()
    try {
      const config = this.getConfig(accountId)
      await apiPost(this.fetchImpl, config, EP_GET_UPDATES, { get_updates_buf: '' }, 5000)
      return {
        status: 'healthy',
        accountId,
        checks: [
          {
            id: 'account_config',
            status: 'pass',
            message: 'WeChat iLink account config is present.',
            observedAt,
          },
          {
            id: 'ilink_getupdates',
            status: 'pass',
            message: 'iLink getupdates responded.',
            observedAt,
          },
        ],
      }
    } catch (error) {
      return {
        status: 'unavailable',
        accountId,
        checks: [
          {
            id: 'ilink_getupdates',
            status: 'fail',
            message: error instanceof Error ? error.message : 'WeChat diagnostics failed.',
            observedAt,
          },
        ],
      }
    }
  }

  connect(accountId: string): void {
    if (this.accounts.has(accountId)) {
      return
    }
    const config = this.getConfig(accountId)
    const connected: ConnectedWeChatAccount = {
      config,
      abortController: new AbortController(),
      syncBuf: '',
      recentMessageIds: new Map(),
    }
    this.accounts.set(accountId, connected)
    if (this.startPolling) {
      void this.pollLoop(connected)
    }
    this.logger.info('WeChat transport connected', {
      accountId,
      accountExternalId: config.accountExternalId,
    })
  }

  disconnect(accountId: string): void {
    const connected = this.accounts.get(accountId)
    if (!connected) {
      return
    }
    this.accounts.delete(accountId)
    connected.abortController.abort()
  }

  async startAccountSetup(
    input: TransportPluginAccountSetupStartInput
  ): Promise<TransportPluginAccountSetupStartResult> {
    if (input.methodId !== QR_SETUP_METHOD_ID) {
      throw new Error(`Unsupported WeChat setup method: ${input.methodId}`)
    }

    const initialValues = input.initialValues ?? {}
    const baseUrl = trimTrailingSlash(readString(initialValues.baseUrl) ?? ILINK_BASE_URL)
    const botType = readString(initialValues.botType) ?? '3'
    const timeoutMs = readNumber(initialValues.timeoutMs) ?? this.setupTimeoutMs
    const qr = await getWeChatQrCode({
      fetchImpl: this.fetchImpl,
      baseUrl,
      botType,
    })
    const sessionId = randomUUID()
    const startedAt = new Date().toISOString()
    const expiresAtMs = Date.now() + timeoutMs
    const expiresAt = new Date(expiresAtMs).toISOString()
    const session: WeChatQrSetupSession = {
      sessionId,
      accountId: input.accountId,
      methodId: input.methodId,
      qrcode: qr.qrcode,
      baseUrl,
      expiresAtMs,
      abortController: new AbortController(),
    }
    this.setupSessions.set(sessionId, session)

    if (this.startSetupPolling) {
      setTimeout(() => {
        void this.pollQrSetupSession(session)
      }, 0)
    }

    const qrEvent: TransportPluginAccountSetupEvent = {
      type: 'qr',
      accountId: input.accountId,
      methodId: input.methodId,
      sessionId,
      qrText: qr.qrcode,
      qrImageDataUrl: qr.qrcodeImgContent ?? undefined,
      qrUrl: qr.qrcode.startsWith('http') ? qr.qrcode : undefined,
      expiresAt,
    }

    return {
      accountId: input.accountId,
      methodId: input.methodId,
      sessionId,
      startedAt,
      expiresAt,
      events: [qrEvent],
    }
  }

  cancelAccountSetup(sessionId: string): void {
    const session = this.setupSessions.get(sessionId)
    if (!session) {
      return
    }
    this.setupSessions.delete(sessionId)
    session.abortController.abort()
    void this.emitAccountSetupEvent({
      type: 'status',
      accountId: session.accountId,
      methodId: session.methodId,
      sessionId: session.sessionId,
      state: 'cancelled',
      message: 'WeChat QR setup was cancelled.',
    })
  }

  async send(command: ImDeliveryCommand): Promise<ImDeliveryResult> {
    const connected = this.accounts.get(command.accountId)
    if (!connected) {
      return {
        status: 'failed',
        retryable: true,
        error: `WeChat account is not connected: ${command.accountId}`,
      }
    }

    const toUserId = command.audience.externalUserId ?? command.audience.externalChatId
    if (!toUserId) {
      return {
        status: 'failed',
        retryable: false,
        error: 'WeChat delivery requires audience.externalUserId or audience.externalChatId.',
      }
    }

    const contextToken = this.contextTokens.get(contextKey(command.accountId, toUserId)) ?? null
    const text = deliveryPayloadToText(command.payload)

    try {
      let response = await this.sendText(connected.config, toUserId, text, contextToken)
      if (isSessionExpired(response) && contextToken) {
        this.contextTokens.delete(contextKey(command.accountId, toUserId))
        response = await this.sendText(connected.config, toUserId, text, null)
      }
      if (!isWeChatSuccess(response)) {
        return {
          status: 'failed',
          retryable: !isPermanentWeChatError(response),
          error: JSON.stringify(response),
          raw: response,
        }
      }
      return {
        status: 'sent',
        externalMessageId: extractWeChatMessageId(response),
        raw: response,
      }
    } catch (error) {
      return {
        status: 'failed',
        retryable: true,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  listTargets(input: TransportTargetListQuery): TransportTargetEntry[] {
    const targetId = readString(input.query)
    if (!targetId) {
      return []
    }
    const isGroup = targetId.includes('@chatroom')
    return [
      {
        transportId: WECHAT_TRANSPORT_ID,
        transportAccountId: input.accountId,
        externalChatId: targetId,
        externalThreadId: null,
        externalUserId: isGroup ? null : targetId,
        channelKind: isGroup ? 'group' : 'dm',
        title: targetId,
        description: 'WeChat platform user or group id. Internal route ids are intentionally not exposed.',
        source: 'plugin',
        targetKind: isGroup ? 'group' : 'dm',
      },
    ]
  }

  onInbound(handler: (event: ImTransportInboundEvent) => Promise<void> | void): () => void {
    this.inboundHandlers.add(handler)
    return () => {
      this.inboundHandlers.delete(handler)
    }
  }

  onAccountSetupEvent(
    handler: (event: TransportPluginAccountSetupEvent) => Promise<void> | void
  ): () => void {
    this.setupHandlers.add(handler)
    return () => {
      this.setupHandlers.delete(handler)
    }
  }

  rememberContextTokenForTest(peerId: string, contextToken: string, accountId = 'default'): void {
    this.contextTokens.set(contextKey(accountId, peerId), contextToken)
  }

  private getConfig(accountId: string): WeChatAccountConfig {
    const raw = this.resolveConfig?.(accountId) ?? null
    const config = resolveWeChatAccountConfig(accountId, raw)
    if (!config.accountExternalId) {
      throw new TransportConnectError('WeChat accountExternalId is required. Run pnpm run login first.', {
        code: 'WECHAT_ACCOUNT_EXTERNAL_ID_REQUIRED',
        retryable: false,
      })
    }
    if (!config.token) {
      throw new TransportConnectError('WeChat token is required. Run pnpm run login first.', {
        code: 'WECHAT_TOKEN_REQUIRED',
        retryable: false,
      })
    }
    return config
  }

  private async sendText(
    config: WeChatAccountConfig,
    toUserId: string,
    text: string,
    contextToken: string | null
  ): Promise<Record<string, unknown>> {
    return apiPost(
      this.fetchImpl,
      config,
      EP_SEND_MESSAGE,
      createWeChatSendPayload({
        toUserId,
        text,
        contextToken,
      }),
      15_000
    )
  }

  private async pollLoop(connected: ConnectedWeChatAccount): Promise<void> {
    while (!connected.abortController.signal.aborted) {
      try {
        await this.pollOnce(connected)
      } catch (error) {
        if (!connected.abortController.signal.aborted) {
          this.logger.warn('WeChat poll failed', error)
          await delay(this.pollIntervalMs, undefined, { signal: connected.abortController.signal }).catch(() => undefined)
        }
      }
    }
  }

  private async pollOnce(connected: ConnectedWeChatAccount): Promise<void> {
    const response = await apiPost(
      this.fetchImpl,
      connected.config,
      EP_GET_UPDATES,
      { get_updates_buf: connected.syncBuf },
      LONG_POLL_TIMEOUT_MS
    )
    connected.syncBuf = readString(response.get_updates_buf) ?? readString(response.next_buf) ?? connected.syncBuf
    const messages = Array.isArray(response.msgs) ? response.msgs : []
    for (const rawMessage of messages) {
      const message = rawMessage as WeChatIlinkMessage
      const event = buildWeChatInboundEvent({
        accountId: connected.config.accountId,
        accountExternalId: connected.config.accountExternalId,
        message,
        allowedUserIds: connected.config.allowedUserIds,
        allowedGroupIds: connected.config.allowedGroupIds,
        groupPolicy: connected.config.groupPolicy,
        includeSelfMessages: connected.config.includeSelfMessages,
      })
      if (!event || this.isDuplicate(connected, event.message.id)) {
        continue
      }
      const contextToken = readString(message.context_token)
      if (contextToken) {
        this.contextTokens.set(contextKey(connected.config.accountId, event.sender.id), contextToken)
        this.contextTokens.set(contextKey(connected.config.accountId, event.chat.id), contextToken)
      }
      await this.emitInbound(event)
    }
  }

  private async pollQrSetupSession(session: WeChatQrSetupSession): Promise<void> {
    let currentBaseUrl = session.baseUrl
    while (!session.abortController.signal.aborted && Date.now() < session.expiresAtMs) {
      try {
        const statusResponse = await pollWeChatQrStatus({
          fetchImpl: this.fetchImpl,
          baseUrl: currentBaseUrl,
          qrcode: session.qrcode,
        })
        const status = readString(statusResponse.status) ?? 'wait'
        if (status === 'scaned_but_redirect') {
          const redirectHost = readString(statusResponse.redirect_host)
          if (redirectHost) {
            currentBaseUrl = `https://${redirectHost}`
          }
          await this.emitQrSetupStatus(session, 'waiting_confirm', 'QR code scanned; waiting for confirmation.')
        } else if (status === 'scaned' || status === 'scanned') {
          await this.emitQrSetupStatus(session, 'scanned', 'QR code scanned.')
        } else {
          await this.emitQrSetupStatus(session, 'waiting_scan', 'Waiting for QR scan.')
        }

        if (status === 'confirmed') {
          const accountExternalId = readString(statusResponse.ilink_bot_id)
          const token = readString(statusResponse.bot_token)
          if (!accountExternalId || !token) {
            throw new Error('WeChat QR login confirmed but did not return ilink_bot_id and bot_token.')
          }
          this.setupSessions.delete(session.sessionId)
          await this.emitAccountSetupEvent({
            type: 'completed',
            accountId: session.accountId,
            methodId: session.methodId,
            sessionId: session.sessionId,
            config: {
              accountExternalId,
              baseUrl: readString(statusResponse.baseurl) ?? currentBaseUrl,
              userId: readString(statusResponse.ilink_user_id),
            },
            secrets: {
              token,
            },
          })
          return
        }

        if (status === 'expired') {
          this.setupSessions.delete(session.sessionId)
          await this.emitAccountSetupEvent({
            type: 'expired',
            accountId: session.accountId,
            methodId: session.methodId,
            sessionId: session.sessionId,
            reason: 'WeChat QR code expired.',
          })
          return
        }
      } catch (error) {
        if (!session.abortController.signal.aborted) {
          this.setupSessions.delete(session.sessionId)
          await this.emitAccountSetupEvent({
            type: 'failed',
            accountId: session.accountId,
            methodId: session.methodId,
            sessionId: session.sessionId,
            retryable: true,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }

      await delay(this.setupPollIntervalMs, undefined, {
        signal: session.abortController.signal,
      }).catch(() => undefined)
    }

    if (session.abortController.signal.aborted) {
      return
    }
    this.setupSessions.delete(session.sessionId)
    await this.emitAccountSetupEvent({
      type: 'expired',
      accountId: session.accountId,
      methodId: session.methodId,
      sessionId: session.sessionId,
      reason: 'WeChat QR login timed out.',
    })
  }

  private async emitQrSetupStatus(
    session: WeChatQrSetupSession,
    state: TransportPluginAccountSetupEventState,
    message: string
  ): Promise<void> {
    await this.emitAccountSetupEvent({
      type: 'status',
      accountId: session.accountId,
      methodId: session.methodId,
      sessionId: session.sessionId,
      state,
      message,
    })
  }

  private isDuplicate(connected: ConnectedWeChatAccount, messageId: string): boolean {
    const now = Date.now()
    for (const [id, seenAt] of connected.recentMessageIds) {
      if (now - seenAt > 5 * 60 * 1000) {
        connected.recentMessageIds.delete(id)
      }
    }
    if (connected.recentMessageIds.has(messageId)) {
      return true
    }
    connected.recentMessageIds.set(messageId, now)
    return false
  }

  private async emitInbound(event: ImTransportInboundEvent): Promise<void> {
    for (const handler of this.inboundHandlers) {
      await handler(event)
    }
  }

  private async emitAccountSetupEvent(event: TransportPluginAccountSetupEvent): Promise<void> {
    for (const handler of this.setupHandlers) {
      await handler(event)
    }
  }
}

export async function getWeChatQrCode(input: {
  fetchImpl?: FetchLike
  baseUrl?: string
  botType?: string
} = {}): Promise<{ qrcode: string; qrcodeImgContent: string | null }> {
  const fetchImpl = input.fetchImpl ?? fetch
  const baseUrl = trimTrailingSlash(input.baseUrl ?? ILINK_BASE_URL)
  const botType = input.botType ?? '3'
  const response = await apiGet(fetchImpl, baseUrl, `${EP_GET_BOT_QR}?bot_type=${encodeURIComponent(botType)}`)
  const qrcode = readString(response.qrcode)
  if (!qrcode) {
    throw new Error('WeChat QR response did not include qrcode.')
  }
  return {
    qrcode,
    qrcodeImgContent: readString(response.qrcode_img_content),
  }
}

export async function pollWeChatQrStatus(input: {
  fetchImpl?: FetchLike
  baseUrl?: string
  qrcode: string
}): Promise<Record<string, unknown>> {
  const fetchImpl = input.fetchImpl ?? fetch
  const baseUrl = trimTrailingSlash(input.baseUrl ?? ILINK_BASE_URL)
  return apiGet(fetchImpl, baseUrl, `${EP_GET_QR_STATUS}?qrcode=${encodeURIComponent(input.qrcode)}`)
}

export async function runWeChatQrLogin(input: {
  fetchImpl?: FetchLike
  baseUrl?: string
  botType?: string
  timeoutMs?: number
  pollIntervalMs?: number
  onQrCode?: (qrcodeUrlOrToken: string) => void
  onStatus?: (status: string) => void
} = {}): Promise<WeChatQrLoginResult> {
  const fetchImpl = input.fetchImpl ?? fetch
  const baseUrl = trimTrailingSlash(input.baseUrl ?? ILINK_BASE_URL)
  const qr = await getWeChatQrCode({ fetchImpl, baseUrl, botType: input.botType })
  input.onQrCode?.(qr.qrcodeImgContent ?? qr.qrcode)

  const deadline = Date.now() + (input.timeoutMs ?? QR_SETUP_TIMEOUT_MS)
  let currentBaseUrl = baseUrl
  while (Date.now() < deadline) {
    const statusResponse = await pollWeChatQrStatus({
      fetchImpl,
      baseUrl: currentBaseUrl,
      qrcode: qr.qrcode,
    })
    const status = readString(statusResponse.status) ?? 'wait'
    input.onStatus?.(status)
    if (status === 'scaned_but_redirect') {
      const redirectHost = readString(statusResponse.redirect_host)
      if (redirectHost) {
        currentBaseUrl = `https://${redirectHost}`
      }
    }
    if (status === 'confirmed') {
      const accountExternalId = readString(statusResponse.ilink_bot_id)
      const token = readString(statusResponse.bot_token)
      if (!accountExternalId || !token) {
        throw new Error('WeChat QR login confirmed but did not return ilink_bot_id and bot_token.')
      }
      return {
        accountExternalId,
        token,
        baseUrl: readString(statusResponse.baseurl) ?? currentBaseUrl,
        userId: readString(statusResponse.ilink_user_id),
      }
    }
    if (status === 'expired') {
      throw new Error('WeChat QR code expired. Run pnpm run login again.')
    }
    await delay(input.pollIntervalMs ?? 1500)
  }
  throw new Error('WeChat QR login timed out.')
}

async function apiPost(
  fetchImpl: FetchLike,
  config: Pick<WeChatAccountConfig, 'baseUrl' | 'token'>,
  endpoint: string,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const body = JSON.stringify({ ...payload, base_info: { channel_version: CHANNEL_VERSION } })
  const response = await fetchImpl(`${config.baseUrl}/${endpoint}`, {
    method: 'POST',
    headers: ilinkHeaders(config.token, body),
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`iLink POST ${endpoint} HTTP ${response.status}: ${text.slice(0, 200)}`)
  }
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

async function apiGet(fetchImpl: FetchLike, baseUrl: string, endpoint: string): Promise<Record<string, unknown>> {
  const response = await fetchImpl(`${baseUrl}/${endpoint}`, {
    method: 'GET',
    headers: {
      'iLink-App-Id': ILINK_APP_ID,
      'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
    },
    signal: AbortSignal.timeout(35_000),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`iLink GET ${endpoint} HTTP ${response.status}: ${text.slice(0, 200)}`)
  }
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

function ilinkHeaders(token: string, body: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    'X-WECHAT-UIN': randomWeChatUin(),
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
    Authorization: `Bearer ${token}`,
  }
}

function randomWeChatUin(): string {
  const value = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(value)).toString('base64')
}

function guessWeChatChat(
  message: WeChatIlinkMessage,
  accountExternalId: string
): { id: string; kind: 'dm' | 'group' } {
  const roomId = readString(message.room_id) ?? readString(message.chat_room_id)
  const toUserId = readString(message.to_user_id)
  const senderId = readString(message.from_user_id) ?? ''
  const isGroup =
    Boolean(roomId) ||
    senderId.includes('@chatroom') ||
    Boolean(toUserId && accountExternalId && toUserId !== accountExternalId && message.msg_type === 1)
  if (isGroup) {
    return {
      id: roomId ?? toUserId ?? senderId,
      kind: 'group',
    }
  }
  return {
    id: senderId,
    kind: 'dm',
  }
}

function extractWeChatText(itemList: WeChatIlinkMessage['item_list']): string | null {
  if (!Array.isArray(itemList)) {
    return null
  }
  const parts = itemList
    .filter((item) => item.type === ITEM_TEXT || item.text_item?.text)
    .map((item) => readString(item.text_item?.text))
    .filter((item): item is string => Boolean(item))
  return parts.length ? parts.join('\n') : null
}

function deliveryPayloadToText(payload: ImDeliveryPayload): string {
  if (payload.kind === 'text') {
    return payload.text
  }
  if (payload.kind === 'markdown') {
    return payload.markdown || payload.fallbackText
  }
  if ('fallbackText' in payload && payload.fallbackText) {
    return payload.fallbackText
  }
  return payload.kind === 'typing' ? '' : JSON.stringify(payload)
}

function isWeChatSuccess(response: Record<string, unknown>): boolean {
  const errcode = readNumber(response.errcode)
  const ret = readNumber(response.ret)
  return (errcode === null || errcode === 0) && (ret === null || ret === 0)
}

function isSessionExpired(response: Record<string, unknown>): boolean {
  return readNumber(response.errcode) === SESSION_EXPIRED_ERRCODE || readNumber(response.ret) === SESSION_EXPIRED_ERRCODE
}

function isPermanentWeChatError(response: Record<string, unknown>): boolean {
  return readNumber(response.errcode) === 40001 || readNumber(response.ret) === 40001
}

function extractWeChatMessageId(response: Record<string, unknown>): string | null {
  const msg = response.msg
  if (msg && typeof msg === 'object') {
    const id = (msg as { message_id?: unknown; msg_id?: unknown; client_id?: unknown }).message_id ??
      (msg as { message_id?: unknown; msg_id?: unknown; client_id?: unknown }).msg_id ??
      (msg as { message_id?: unknown; msg_id?: unknown; client_id?: unknown }).client_id
    return readString(id)
  }
  return readString(response.message_id) ?? readString(response.msg_id) ?? readString(response.client_id)
}

function contextKey(accountId: string, peerId: string): string {
  return `${accountId}:${peerId}`
}

function isWeChatAccountConfig(value: unknown): value is WeChatAccountConfig {
  return Boolean(value && typeof value === 'object' && 'accountId' in value && 'accountExternalId' in value && 'token' in value)
}

function parseGroupPolicy(value: string | null): WeChatAccountConfig['groupPolicy'] {
  if (value === 'all' || value === 'allowlist' || value === 'disabled') {
    return value
  }
  return 'disabled'
}

function parseCsvSet(value: string | null): Set<string> | null {
  const parts = value
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return parts?.length ? new Set(parts) : null
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '')
}

function readString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed || null
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function readBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'true') {
      return true
    }
    if (value.toLowerCase() === 'false') {
      return false
    }
  }
  return null
}
