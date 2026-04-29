import {
  WECHAT_TRANSPORT_MANIFEST,
  WeChatTransportPlugin,
  resolveWeChatAccountConfig,
} from './wechat-transport.js'
import type {
  BuiltinPluginModule,
  ImTransportPlugin,
  TransportRegisterContext,
} from './piagent-types.js'

export const register = (ctx: TransportRegisterContext): ImTransportPlugin =>
  new WeChatTransportPlugin({
    logger: ctx.logger,
    resolveAccountConfig: (accountId) =>
      resolveWeChatAccountConfig(accountId, ctx.getAccountConfig?.(accountId) ?? null),
  })

export const weChatTransportModule: BuiltinPluginModule<
  ImTransportPlugin,
  TransportRegisterContext
> = {
  manifest: WECHAT_TRANSPORT_MANIFEST,
  register,
}

export default {
  register,
}
