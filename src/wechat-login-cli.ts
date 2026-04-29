import { pathToFileURL } from 'node:url'
import { runWeChatQrLogin } from './wechat-transport.js'

export async function main(): Promise<void> {
  const result = await runWeChatQrLogin({
    onQrCode: (value) => {
      console.log('请使用微信扫描以下二维码链接：')
      console.log(value)
    },
    onStatus: (status) => {
      if (status === 'scaned') {
        console.log('已扫码，请在微信里确认登录。')
      } else if (status === 'wait') {
        process.stdout.write('.')
      }
    },
  })

  console.log('\n登录成功，将以下值填入 WeChat 插件账号配置：')
  console.log(
    JSON.stringify(
      {
        accountExternalId: result.accountExternalId,
        token: result.token,
        baseUrl: result.baseUrl,
        userId: result.userId ?? null,
      },
      null,
      2
    )
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
