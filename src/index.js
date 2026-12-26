// エントリーポイント：ボットを接続し、プラグインを読み込んでエージェントを起動する
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')
const { plugin: pvp } = require('mineflayer-pvp')
const { plugin: collectBlock } = require('mineflayer-collectblock')
const { plugin: tool } = require('mineflayer-tool')
const config = require('./config')
const { Agent } = require('./agent')

function start () {
  console.log(`接続中: ${config.host}:${config.port} as ${config.username}`)
  const bot = mineflayer.createBot({
    host: config.host,
    port: config.port,
    username: config.username,
    version: config.version,
    auth: config.auth
  })

  // ワールドの識別に使う「シードのハッシュ」をログイン時に受け取っておく
  bot._client.once('login', (packet) => {
    const h = packet.hashedSeed ?? packet.worldState?.hashedSeed
    if (h !== undefined && h !== null) {
      bot.hashedSeed = JSON.stringify(h, (_, v) => typeof v === 'bigint' ? v.toString() : v)
    }
  })

  bot.loadPlugin(pathfinder)
  bot.loadPlugin(tool)
  bot.loadPlugin(collectBlock)
  bot.loadPlugin(pvp)

  bot.once('spawn', () => new Agent(bot, config))

  bot.on('kicked', (reason) => console.log('キックされました:', reason))
  bot.on('error', (err) => console.log('エラー:', err.message))
  bot.once('end', (reason) => {
    console.log(`切断されました (${reason})。10秒後に再接続します`)
    setTimeout(start, 10000)
  })
}

process.on('unhandledRejection', (e) => console.log('未処理のエラー:', e?.message || e))
start()
