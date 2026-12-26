// エージェント本体：計画ループ・反射（戦闘）・チャットコマンドをまとめる
const { Movements } = require('mineflayer-pathfinder')
const { goals } = require('mineflayer-pathfinder')
const { Memory } = require('./memory')
const { Base } = require('./base')
const { Combat } = require('./skills/combat')
const { eatIfHungry, isNight, sleepInBed } = require('./skills/survival')
const { goToBlock } = require('./skills/movement')
const { buildPlan, buildRoutine } = require('./brain')
const { sleep, freeSlots, count } = require('./util')

class Agent {
  constructor (bot, config) {
    this.bot = bot
    this.config = config
    bot.agent = this

    this.memory = new Memory()
    this.base = new Base(bot, this.memory)
    this.combat = new Combat(bot, config)
    this.plan = buildPlan(this)
    this.routine = buildRoutine(this)

    this.running = true
    this.paused = false
    this.cooldowns = {}
    this.currentStep = null
    this.lastCombatStart = 0
    this.chatQueue = []

    this.combat.on('start', () => { this.lastCombatStart = Date.now() })
    this.setupMovements()
    this.setupChat()
    bot.on('death', () => this.log('やられてしまった…リスポーンしてやり直します'))
    bot.once('end', () => { this.running = false })

    this.log('起動しました。拠点づくりを始めます')
    this.loop().catch(e => console.error('ループが停止しました', e))
  }

  // ---- パス探索の設定 ----
  setupMovements () {
    const bot = this.bot
    const m = new Movements(bot)
    m.canDig = true
    m.allowSprinting = true
    // 泳ぐルートを避ける（海や湖を延々と泳がないように）
    if ('liquidCost' in m) m.liquidCost = 5
    // ベッドは壊さない（チェストは既定で壊さない設定）
    for (const name of Object.keys(bot.registry.blocksByName)) {
      if (name.endsWith('_bed')) m.blocksCantBreak.add(bot.registry.blocksByName[name].id)
    }
    // 完成した拠点の壁・床・屋根をパス探索で掘らない
    if (Array.isArray(m.exclusionAreasBreak)) {
      m.exclusionAreasBreak.push(block =>
        this.base.built && this.base.isProtected(block.position) ? 100 : 0)
    }
    bot.pathfinder.setMovements(m)
    // プラグインが独自の設定で上書きしないよう、同じ設定を渡す
    if (bot.collectBlock) bot.collectBlock.movements = m
    if (bot.pvp) bot.pvp.movements = m
    this.movements = m
  }

  // ---- ログ ----
  log (msg, toChat = true) {
    const time = new Date().toLocaleTimeString('ja-JP')
    console.log(`[${time}] ${msg}`)
    if (toChat && this.config.chatLog) this.say(msg)
  }

  say (msg) {
    this.chatQueue.push(String(msg).slice(0, 200))
    if (this.chatTimer) return
    this.chatTimer = setInterval(() => {
      const next = this.chatQueue.shift()
      if (next && this.running) this.bot.chat(next)
      if (!this.chatQueue.length) { clearInterval(this.chatTimer); this.chatTimer = null }
    }, 1200)
  }

  // ---- 割り込み制御 ----
  async waitUntilSafe () {
    while (this.combat.active || this.paused) await sleep(250)
  }

  // t 以降に戦闘が始まったか（作業が戦闘で中断されたかの判定）
  interruptedSince (t) { return this.combat.active || this.lastCombatStart >= t }

  setCooldown (key, ms) { this.cooldowns[key] = Date.now() + ms }
  cooldownActive (key) { return (this.cooldowns[key] || 0) > Date.now() }

  // ステップを実行。戦闘で中断されたら戦闘後にやり直し、失敗が続いたら一時保留する。
  async runStep (step) {
    if (this.currentStep !== step.name) {
      this.currentStep = step.name
      this.log(`▶ ${step.name}`)
    }
    let failures = 0
    while (this.running) {
      await this.waitUntilSafe()
      const startedAt = Date.now()
      try {
        await step.run()
        return true
      } catch (e) {
        if (this.interruptedSince(startedAt)) {
          continue // 戦闘による中断 → 戦闘後に再開
        }
        failures++
        this.log(`⚠ ${step.name} に失敗 (${failures}/3): ${e.message}`)
        if (failures >= 3) {
          this.setCooldown(step.name, 60 * 1000)
          return false
        }
        await sleep(2000)
      }
    }
    return false
  }

  async sleepRoutine () {
    const bot = this.bot
    await this.base.enter()
    await goToBlock(bot, this.base.homeSpot)
    const result = await sleepInBed(bot, bot.blockAt(this.base.bedFoot))
    if (result === 'monsters') {
      if (!this.cooldownActive('monsterMsg')) {
        this.log('近くに敵がいて眠れません。拠点の中で待ちます')
        this.setCooldown('monsterMsg', 60 * 1000)
      }
      await sleep(5000)
    }
  }

  // ---- メインループ ----
  async loop () {
    await sleep(2000)
    while (this.running) {
      await this.waitUntilSafe()
      await eatIfHungry(this.bot, this.config.eatBelowFood)

      if (isNight(this.bot) && this.base.hasBed()) {
        await this.runStep({ name: '夜になったので拠点に戻って寝る', run: () => this.sleepRoutine() })
      } else if (freeSlots(this.bot) < 4 && this.base.hasChest() &&
                 this.base.needsDeposit() && !this.cooldownActive('deposit')) {
        this.setCooldown('deposit', 2 * 60 * 1000) // チェスト満杯で無限ループしないように
        await this.runStep({ name: '持ち物がいっぱいなのでチェストに格納', run: () => this.base.deposit() })
      } else {
        const step = this.plan.find(s => !s.done() && !this.cooldownActive(s.name))
        await this.runStep(step || this.routine)
      }
      await sleep(200)
    }
  }

  // ---- チャットコマンド（将来 LLM に置き換える入口） ----
  setupChat () {
    const bot = this.bot
    bot.on('chat', async (username, message) => {
      if (username === bot.username) return
      const cmd = message.trim()
      if (cmd === '!status') {
        const p = bot.entity.position.floored()
        const o = this.base.origin
        this.say(`HP ${Math.round(bot.health)}/20 空腹 ${bot.food}/20 位置 (${p.x},${p.y},${p.z})`)
        this.say(`作業: ${this.currentStep || 'なし'} / 拠点: ${o ? `(${o.x},${o.y},${o.z})` : '未定'}${this.base.built ? ' 完成' : ''}`)
        this.say(`ベッド:${this.base.hasBed() ? '○' : '×'} チェスト:${this.base.hasChest() ? '○' : '×'} たいまつ:${this.base.hasTorch() ? '○' : '×'} かまど:${this.base.hasFurnace() ? '○' : '×'}`)
        this.say(`ダイヤモンド: 手持ち ${count(bot, 'diamond')} 個 / 累計 ${this.memory.get('diamondsTotal', 0)} 個`)
      } else if (cmd === '!pause') {
        this.paused = true
        bot.pathfinder.setGoal(null)
        this.say('一時停止します（!resume で再開）')
      } else if (cmd === '!resume') {
        this.paused = false
        this.say('再開します')
      } else if (cmd === '!come') {
        const player = bot.players[username]?.entity
        if (!player) return this.say('姿が見えません')
        this.paused = true
        this.say('そっちに行きます（!resume で作業に戻ります）')
        const p = player.position
        bot.pathfinder.setGoal(new goals.GoalNear(p.x, p.y, p.z, 2))
      }
    })
  }
}

module.exports = { Agent }
