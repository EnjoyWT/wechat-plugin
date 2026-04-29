# WeChat Transport Plugin

PiAgent IM v2 transport plugin for WeChat through Tencent iLink Bot API.

## Runtime

- Platform transport id: `wechat`
- Account mode: single account, `supportsMultipleAccounts: false`
- Inbound: iLink `ilink/bot/getupdates` long polling
- Outbound: iLink `ilink/bot/sendmessage`
- Login: QR login helper via `pnpm run login`
- Target ids: WeChat user ids or group ids only. Internal PiAgent route ids are never returned as send targets.

## QR Login

Run:

```bash
pnpm install
pnpm run login
```

Scan the printed WeChat QR link. On success the command prints:

```json
{
  "accountExternalId": "...",
  "token": "...",
  "baseUrl": "https://ilinkai.weixin.qq.com",
  "userId": "..."
}
```

Use these values in the PiAgent plugin account settings.

## Account Settings

Required:

- `accountExternalId`: `ilink_bot_id` returned by QR login
- `token`: `bot_token` returned by QR login

Optional:

- `baseUrl`: iLink base URL, default `https://ilinkai.weixin.qq.com`
- `allowedUserIds`: comma-separated DM sender allowlist
- `groupPolicy`: `disabled`, `allowlist`, or `all`; default `disabled`
- `allowedGroupIds`: comma-separated group ids when `groupPolicy=allowlist`

## Development

```bash
pnpm install
pnpm run check
```

## Notes

iLink requires the latest `context_token` for reliable replies. The plugin caches context tokens from inbound messages and retries once without the token when iLink returns session-expired `-14`. Phase 1 implements text messages only; media upload/download can be added later from the Hermes reference implementation.
