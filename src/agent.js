// エージェント本体：計画ループ・反射（戦闘）・チャットコマンドをまとめる
const { Movements } = require('mineflayer-pathfinder')
const { goals } = require('mineflayer-pathfinder')
const { Memory, ago, roundPos } = require('./memory')
const { Base } = require('./base')
const { Combat } = require('./skills/combat')
const { Breath, isWater } = require('./skills/water')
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
    this.base = null // ワールドの記憶を読み込んでから作る
    this.combat = new Combat(bot, config)
    this.breath = new Breath(bot) // 溺れそうになったら浮上する反射

    this.running = true
    this.paused = false
    this.cooldowns = {}
    this.currentStep = null
    this.lastCombatStart = 0
    this.chatQueue = []

    this.combat.on('start', (target, mode) => {
      this.lastCombatStart = Date.now()
      const action = mode === 'flee' ? '逃走' : '反撃'
      this.memory.journal?.('combat', `${target.name} に攻撃されて${action}`, bot.entity.position)
    })
    this.setupMovements()
    this.setupChat()
    bot.on('death', () => this.onDeath())
    bot.once('end', () => { this.running = false; this.saveSession() })

    this.init().catch(e => console.error('起動に失敗しました', e))
  }

  // ---- 起動：ワールドを特定して記憶を読み込み、前回の続きから再開する ----
  async init () {
    const bot = this.bot
    // ワールドのスポーン地点が届くのを少し待つ（ワールドの識別に使う）
    for (let i = 0; i < 20 && !bot.spawnPoint; i++) await sleep(250)
    const worldId = Memory.makeWorldId(this.config.host, bot.spawnPoint)
    this.memory.load(worldId)

    this.base = new Base(bot, this.memory)
    this.plan = buildPlan(this)
    this.routine = buildRoutine(this)

    this.announceResume()
    this.memory.journal('session', 'セッション開始', bot.entity.position)

    // 30秒ごとに今の状態を保存（突然切断されても続きから再開できるように）
    this.heartbeat = setInterval(() => this.saveSession(), 30000)
    bot.once('end', () => clearInterval(this.heartbeat))

    await this.loop()
  }

  saveSession () {
    if (!this.memory.file) return
    const p = this.bot.entity?.position
    this.memory.set('lastSession', {
      t: Date.now(),
      step: this.currentStep,
      pos: p ? roundPos(p) : null
    })
  }

  // 前回の記憶を要約してチャットで伝える
  announceResume () {
    const mem = this.memory
    if (mem.isNewWorld) {
      this.log('はじめてのワールドです。拠点づくりから始めます')
      return
    }
    const last = mem.get('lastSession')
    const o = this.base.origin
    const lines = []
    lines.push(last
      ? `前回（${ago(last.t)}）は「${last.step || '準備中'}」をしていました。続きから再開します`
      : '前回の記憶を引き継いで再開します')
    if (o) {
      const furniture = [
        this.base.built ? '完成' : '建設途中',
        mem.get('chestContents') ? 'チェストあり' : null
      ].filter(Boolean).join('・')
      lines.push(`拠点は (${o.x}, ${o.y}, ${o.z}) にあります（${furniture}）`)
    }
    const mine = mem.get('mine')
    if (mine) lines.push(`採掘用の階段は高さ ${mine.y} まで掘ってあります`)
    const diamonds = mem.get('diamondsTotal', 0)
    if (diamonds) lines.push(`これまでに集めたダイヤモンドは ${diamonds} 個です`)
    for (const l of lines) this.log(l)
  }

  onDeath () {
    const bot = this.bot
    const p = bot.entity.position
    // 死因を推定：水中で酸素切れ → 溺死、溶岩の中 → 溶岩
    const here = bot.blockAt(p.floored())
    const head = bot.blockAt(p.offset(0, 1.6, 0).floored())
    let cause = 'other'
    if (here?.name === 'lava' || head?.name === 'lava') cause = 'lava'
    else if (bot.oxygenLevel === 0 || isWater(head)) cause = 'drown'
    const label = { lava: '溶岩', drown: '溺死', other: '' }[cause]

    this.log(`やられてしまった…${label ? `（${label}）` : ''}（${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}）`)
    // 溺死・溶岩なら、その場所は危険地帯として覚え、拾いにも戻らない
    if (cause !== 'other') this.addDangerZone(p, cause)
    this.memory.set('lastDeath', { t: Date.now(), pos: roundPos(p), cause, recovered: cause !== 'other' })
    this.memory.journal('death', `やられた${label ? `（${label}）` : ''}`, p)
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
        this.base?.built && this.base.isProtected(block.position) ? 100 : 0)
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
    while (this.combat.active || this.breath.active || this.paused) await sleep(250)
  }

  // 溺れた・溶岩で死んだ場所の近く（半径8）か。そこの資源は狙わない
  isDangerZone (pos) {
    const zones = this.memory.get('dangerZones', [])
    return zones.some(z => Math.hypot(z.x - pos.x, z.y - pos.y, z.z - pos.z) <= 8)
  }

  addDangerZone (pos, reason) {
    const zones = this.memory.get('dangerZones', [])
    zones.push({ ...roundPos(pos), reason, t: Date.now() })
    this.memory.set('dangerZones', zones.slice(-30))
  }

  // t 以降に戦闘が始まったか（作業が戦闘で中断されたかの判定）
  interruptedSince (t) {
    return this.combat.active || this.breath.active ||
      this.lastCombatStart >= t || this.breath.lastStart >= t
  }

  setCooldown (key, ms) { this.cooldowns[key] = Date.now() + ms }
  cooldownActive (key) { return (this.cooldowns[key] || 0) > Date.now() }

  // ステップを実行。戦闘で中断されたら戦闘後にやり直し、失敗が続いたら一時保留する。
  async runStep (step) {
    if (this.currentStep !== step.name) {
      this.currentStep = step.name
      this.log(`▶ ${step.name}`)
      this.memory.journal('step', `開始: ${step.name}`, this.bot.entity.position)
      this.saveSession()
    }
    let failures = 0
    while (this.running) {
      await this.waitUntilSafe()
      const startedAt = Date.now()
      try {
        await step.run()
        if (!step.repeat) this.memory.journal('done', `完了: ${step.name}`)
        return true
      } catch (e) {
        if (this.interruptedSince(startedAt)) {
          continue // 戦闘による中断 → 戦闘後に再開
        }
        failures++
        this.log(`⚠ ${step.name} に失敗 (${failures}/3): ${e.message}`)
        if (failures >= 3) {
          this.memory.journal('fail', `${step.name}: ${e.message}`, this.bot.entity.position)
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
    if (result === 'slept') this.memory.journal('sleep', 'ベッドで寝た')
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
      // 体力が減っているときは、回復のために早めに食べる（満腹に近いほど回復する）
      const threshold = this.bot.health < 14 ? 20 : this.config.eatBelowFood
      await eatIfHungry(this.bot, threshold)

      if (isNight(this.bot) && this.base.hasBed()) {
        await this.runStep({ name: '夜になったので拠点に戻って寝る', repeat: true, run: () => this.sleepRoutine() })
      } else if (freeSlots(this.bot) < 4 && this.base.hasChest() &&
                 this.base.needsDeposit() && !this.cooldownActive('deposit')) {
        this.setCooldown('deposit', 2 * 60 * 1000) // チェスト満杯で無限ループしないように
        await this.runStep({ name: '持ち物がいっぱいなのでチェストに格納', repeat: true, run: () => this.base.deposit() })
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
      if (!this.base) return // 起動処理の途中
      if (cmd === '!status') {
        const p = bot.entity.position.floored()
        const o = this.base.origin
        this.say(`HP ${Math.round(bot.health)}/20 空腹 ${bot.food}/20 位置 (${p.x},${p.y},${p.z})`)
        this.say(`作業: ${this.currentStep || 'なし'} / 拠点: ${o ? `(${o.x},${o.y},${o.z})` : '未定'}${this.base.built ? ' 完成' : ''}`)
        this.say(`ベッド:${this.base.hasBed() ? '○' : '×'} チェスト:${this.base.hasChest() ? '○' : '×'} たいまつ:${this.base.hasTorch() ? '○' : '×'} かまど:${this.base.hasFurnace() ? '○' : '×'}`)
        this.say(`ダイヤモンド: 手持ち ${count(bot, 'diamond')} 個 / 累計 ${this.memory.get('diamondsTotal', 0)} 個`)
      } else if (cmd === '!log') {
        // 最近の行動の記録
        const entries = this.memory.recent(6, e => e.type !== 'combat')
        if (!entries.length) return this.say('まだ記録がありません')
        for (const e of entries) this.say(`[${ago(e.t)}] ${e.msg}`)
      } else if (cmd === '!chest') {
        const c = this.memory.get('chestContents')
        if (!c) return this.say('チェストの中身はまだ記録していません')
        const items = Object.entries(c.items).sort((a, b) => b[1] - a[1])
          .slice(0, 10).map(([n, k]) => `${n}×${k}`).join(', ')
        this.say(`チェストの中身（${ago(c.t)}時点）: ${items || '空'}`)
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
