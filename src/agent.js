// エージェント本体：計画ループ・反射（戦闘）・チャットコマンドをまとめる
const { Movements } = require('mineflayer-pathfinder')
const { goals } = require('mineflayer-pathfinder')
const { Memory, ago, roundPos } = require('./memory')
const { Base } = require('./base')
const { Combat } = require('./skills/combat')
const { Breath, isWater } = require('./skills/water')
const { unstuck } = require('./skills/unstuck')
const { Heat, lavaNear } = require('./skills/hazards')
const { lightIfDark } = require('./skills/light')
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
    this.heat = new Heat(bot) // 溶岩・マグマに触れたら離れる反射

    this.running = true
    this.paused = false
    this.cooldowns = {}
    this.currentStep = null
    this.lastCombatStart = 0
    this.chatQueue = []
    this.abortReason = null // セットされると、実行中の作業は次の確認地点で中断する
    this.failCounts = {} // ステップごとの連続失敗回数（再挑戦までの待ち時間を延ばす）
    this.stationaryUntil = 0 // かまど待ちなど、動かなくても正常な時間
    this.recovering = false
    this.stuckLevel = 0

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
    // ワールドの識別に使う情報（スポーン地点・経過時間）が届くのを待つ
    for (let i = 0; i < 40 && (!bot.spawnPoint || !this.worldAge()); i++) await sleep(250)
    const worldId = Memory.makeWorldId(this.config.host, bot.hashedSeed, bot.spawnPoint)
    this.memory.load(worldId,
      { seedHash: bot.hashedSeed, age: this.worldAge() },
      [Memory.legacyWorldId(this.config.host, bot.spawnPoint)])
    console.log(`ワールドID: ${worldId}`)

    this.setupWorldState()
    if (this.memory.resetReason) {
      this.log(`前回とは別のワールドのようです（${this.memory.resetReason}）。記憶をリセットして始めます`)
    }
    this.announceResume()
    this.memory.journal('session', 'セッション開始', bot.entity.position)

    // 30秒ごとに今の状態を保存（突然切断されても続きから再開できるように）
    this.heartbeat = setInterval(() => this.saveSession(), 30000)
    // 2秒ごとにスタックしていないか確認
    this.anchor = bot.entity.position.clone()
    this.anchorT = Date.now()
    this.watch = setInterval(() => this.checkStuck(), 2000)
    // 4秒ごとに、暗い場所に居続けていないか確認（居続けているならたいまつを置く）
    this.lightAnchor = bot.entity.position.clone()
    this.lightAnchorT = Date.now()
    this.lightTimer = setInterval(() => this.checkLight(), 4000)
    // 0.25秒ごとに、段差にぶつかって止まっていないか確認（止まっていればジャンプ）
    this.stepTimer = setInterval(() => this.stepAssist(), 250)
    bot.once('end', () => {
      clearInterval(this.heartbeat); clearInterval(this.watch)
      clearInterval(this.lightTimer); clearInterval(this.stepTimer)
    })

    await this.loop()
  }

  // ワールドの経過時間（tick）。ワールドを作り直すと 0 から始まる
  worldAge () {
    const age = this.bot.time?.age ?? this.bot.time?.bigAge
    return age ? Number(age) : 0
  }

  // 記憶から拠点・計画を組み立てる（記憶をリセットしたときも呼ぶ）
  setupWorldState () {
    this.base = new Base(this.bot, this.memory)
    this.plan = buildPlan(this)
    this.routine = buildRoutine(this)
    this.cooldowns = {}
    this.failCounts = {}
  }

  // 拠点の記憶が正しいか確認する。記憶の場所に拠点がほとんど残っていなければ
  // （別のワールドの記憶だった、すべて壊された、など）拠点の記憶を消して建て直す
  verifyBase () {
    const base = this.base
    if (!base.built) return
    const missing = base.missingBlocks()
    if (missing === null) return // まだ見えていない
    if (base.hasSkyAccess() === false) {
      const o = base.origin
      this.log(`拠点 (${o.x}, ${o.y}, ${o.z}) は地下にあって危ないので、地上に建て直します`)
      this.memory.journal('base', '地下の拠点を放棄して地上に移る', o)
      this.memory.forgetBase()
      this.setupWorldState()
      return
    }
    if (missing > 70 && !base.hasBed() && !base.hasChest()) {
      const o = base.origin
      this.log(`記憶にある拠点 (${o.x}, ${o.y}, ${o.z}) が見当たりません。新しく建て直します`)
      this.memory.journal('base', '記憶の拠点が見つからないので忘れた', o)
      this.memory.forgetBase()
      this.setupWorldState()
    }
  }

  saveSession () {
    if (!this.memory.file) return
    this.memory.updateAge(this.worldAge())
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
    // 高い所へ行くときに足場として積んでよいブロック
    m.allow1by1towers = true
    const scaffold = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack']
      .map(n => bot.registry.itemsByName[n]?.id).filter(id => id !== undefined)
    if (Array.isArray(m.scafoldingBlocks)) m.scafoldingBlocks = scaffold
    // ベッド・ドアは壊さない（チェストは既定で壊さない設定）
    for (const name of Object.keys(bot.registry.blocksByName)) {
      if (name.endsWith('_bed') || name.endsWith('_door')) m.blocksCantBreak.add(bot.registry.blocksByName[name].id)
    }
    if ('canOpenDoors' in m) m.canOpenDoors = true
    // 完成した拠点の壁・床・屋根をパス探索で掘らない
    // 溶岩のそばのブロックを掘らない（流れ込んでくる）。マグマブロックの上と溶岩のそばは歩かない
    m.dontCreateFlow = true
    if (Array.isArray(m.exclusionAreasStep)) {
      m.exclusionAreasStep.push(block => {
        if (block.name === 'magma_block') return 100
        return lavaNear(bot, block.position.offset(0, 1, 0), 1) ? 60 : 0
      })
    }
    if (Array.isArray(m.exclusionAreasBreak)) {
      m.exclusionAreasBreak.push(block => lavaNear(bot, block.position, 1) ? 100 : 0)
    }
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
    this.checkAbort()
    while (this.combat.active || this.breath.active || this.heat.active || this.paused || this.recovering) await sleep(250)
    this.checkAbort()
  }

  checkAbort () {
    if (this.abortReason) throw new Error(`中断: ${this.abortReason}`)
  }

  // 実行中の作業を止める。作業は次の確認地点（移動・採掘の前など）で例外を出して終わる
  abortCurrent (reason) {
    const bot = this.bot
    this.abortReason = reason
    bot.pathfinder.setGoal(null)
    try { bot.collectBlock.cancelTask?.() } catch (_) {}
    try { bot.stopDigging() } catch (_) {}
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch (_) {}
    // 45秒たっても作業が終わらない（応答のない処理で固まっている）→ 再接続
    const token = Symbol('abort')
    this.abortToken = token
    setTimeout(() => {
      if (this.running && this.abortToken === token && this.abortReason) {
        this.log('作業が止まらないので、再接続してやり直します')
        this.reconnect('abort-timeout')
      }
    }, 45000)
  }

  reconnect (why) {
    this.memory.journal('reconnect', `再接続（${why}）`, this.bot.entity.position)
    this.saveSession()
    this.running = false
    try { this.bot.quit(why) } catch (_) {}
  }

  // 動かなくても正常な時間を宣言する（かまど待ち・拠点での待機など）
  holdStill (ms) { this.stationaryUntil = Math.max(this.stationaryUntil, Date.now() + ms) }

  // ---- 明るさの確保 ----
  // 同じ場所（半径4ブロック）に15秒以上いて、そこが暗ければたいまつを置く
  async checkLight () {
    const bot = this.bot
    if (!this.running || this.lighting) return
    const p = bot.entity.position
    if (p.distanceTo(this.lightAnchor) > 4) {
      this.lightAnchor = p.clone()
      this.lightAnchorT = Date.now()
      return
    }
    if (Date.now() - this.lightAnchorT < 15000) return
    if (this.paused || bot.isSleeping || this.combat.active || this.breath.active ||
        this.recovering || bot.pathfinder.isMoving() || bot.targetDigBlock) return
    this.lighting = true
    try {
      await lightIfDark(bot)
    } catch (_) {
    } finally {
      this.lighting = false
    }
  }

  // ---- 段差の乗り越え ----
  // 移動中に壁へぶつかったまま進めず、目の前が「1段の段差」（足元の高さはふさがり、
  // 頭の上は空いている）ならジャンプする。2段以上の壁なら、スタック検知に任せる
  stepAssist () {
    const bot = this.bot
    if (!this.running || bot.isSleeping || this.recovering || this.jumping) return
    const moving = bot.pathfinder.isMoving() || bot.getControlState?.('forward') || this.combat.fleeing
    if (!moving || !bot.entity.onGround) return
    const v = bot.entity.velocity
    const speed = Math.hypot(v.x, v.z)
    if (!bot.entity.isCollidedHorizontally && speed > 0.02) return

    // 向いている方向の1マス先
    const yaw = bot.entity.yaw
    const p = bot.entity.position
    const ahead = p.offset(-Math.sin(yaw) * 0.8, 0, -Math.cos(yaw) * 0.8).floored()
    const feet = bot.blockAt(ahead)
    const head = bot.blockAt(ahead.offset(0, 1, 0))
    const above = bot.blockAt(ahead.offset(0, 2, 0))
    const overMe = bot.blockAt(p.floored().offset(0, 2, 0))
    const solid = (b) => b && b.boundingBox === 'block'
    if (solid(feet) && !solid(head) && !solid(above) && !solid(overMe)) {
      this.jumping = true
      bot.setControlState('jump', true)
      bot.setControlState('forward', true)
      setTimeout(() => {
        bot.setControlState('jump', false)
        if (!bot.pathfinder.isMoving()) bot.setControlState('forward', false)
        this.jumping = false
      }, 350)
    }
  }

  // ---- スタック検知 ----
  checkStuck () {
    if (!this.running || this.recovering) return
    const bot = this.bot
    const p = bot.entity.position
    const now = Date.now()
    if (p.distanceTo(this.anchor) > 1.5) {
      this.anchor = p.clone()
      this.anchorT = now
      this.stuckLevel = 0
      return
    }
    // 動かないのが正常な状態
    const fighting = this.combat.active && this.combat.mode === 'fight'
    if (this.paused || bot.isSleeping || this.breath.active || this.heat.active || fighting || now < this.stationaryUntil) {
      this.anchorT = now
      return
    }
    const idle = now - this.anchorT
    const moving = bot.pathfinder.isMoving()
    const digging = !!bot.targetDigBlock
    const stuck =
      (moving && idle > 8000) || // 移動しようとしているのに進まない
      (digging && idle > 90000) || // 掘り終わらない
      (!moving && !digging && this.currentStep && idle > 120000) // 何もせず固まっている
    if (stuck) this.handleStuck(idle)
  }

  async handleStuck (idle) {
    this.recovering = true
    this.stuckLevel++
    const level = this.stuckLevel
    const p = this.bot.entity.position
    this.log(`スタックしたようです（${Math.round(idle / 1000)}秒進んでいない）→ 脱出を試みます（段階${level}）`)
    this.memory.journal('stuck', `スタック（段階${level}）: ${this.currentStep || '待機中'}`, p)
    try {
      if (level >= 4) {
        this.log('どうしても抜け出せないので、再接続してやり直します')
        this.reconnect('stuck')
        return
      }
      if (level >= 3) this.abortCurrent('スタックから抜け出せない') // 今の作業はあきらめる
      await unstuck(this.bot, level)
    } catch (e) {
      console.log('脱出処理のエラー:', e.message)
    } finally {
      this.recovering = false
      this.anchor = this.bot.entity.position.clone()
      this.anchorT = Date.now()
    }
  }

  // 失敗が続くステップほど、再挑戦までの待ち時間を延ばす（1分 → 2分 → 4分 … 最大15分）
  penalize (step, why) {
    const n = (this.failCounts[step.name] || 0) + 1
    this.failCounts[step.name] = n
    const ms = Math.min(15 * 60 * 1000, 60 * 1000 * 2 ** (n - 1))
    this.setCooldown(step.name, ms)
    this.memory.journal('fail', `${step.name}: ${why}`, this.bot.entity.position)
    this.log(`「${step.name}」は ${Math.round(ms / 60000)} 分後にもう一度試します`)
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
    return this.combat.active || this.breath.active || this.heat.active ||
      this.lastCombatStart >= t || this.breath.lastStart >= t || this.heat.lastStart >= t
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
      this.abortReason = null
      await this.waitUntilSafe()
      const startedAt = Date.now()
      // 1つのステップに時間をかけすぎたら中断する
      const limit = step.timeoutMs || 20 * 60 * 1000
      const timer = setTimeout(() => this.abortCurrent('時間がかかりすぎた'), limit)
      try {
        await step.run()
        if (!step.repeat) this.memory.journal('done', `完了: ${step.name}`)
        this.failCounts[step.name] = 0
        return true
      } catch (e) {
        if (this.abortReason) {
          this.log(`⏹ ${step.name} を中断しました（${this.abortReason}）`)
          this.penalize(step, this.abortReason)
          return false
        }
        if (this.interruptedSince(startedAt)) {
          continue // 戦闘・息継ぎによる中断 → 終わったら再開
        }
        failures++
        this.log(`⚠ ${step.name} に失敗 (${failures}/3): ${e.message}`)
        if (failures >= 3) {
          this.penalize(step, e.message)
          return false
        }
        await sleep(2000)
      } finally {
        clearTimeout(timer)
        this.abortReason = null
        this.abortToken = null
      }
    }
    return false
  }

  async sleepRoutine () {
    const bot = this.bot
    // ベッドは近く（約3ブロック以内）にいないと使えないので、すぐ隣まで行ってから寝る
    await this.base.approach(this.base.bedFoot, 1.5)
    let result = await sleepInBed(bot, bot.blockAt(this.base.bedFoot))
    if (result === 'far') {
      // まだ遠いと言われた → 頭側の隣に移ってもう一度
      await goToBlock(bot, this.base.useSpot(this.base.bedHead), 15000)
      result = await sleepInBed(bot, bot.blockAt(this.base.bedHead))
    }
    if (result === 'slept') this.memory.journal('sleep', 'ベッドで寝た')
    if (result === 'monsters') {
      if (!this.cooldownActive('monsterMsg')) {
        this.log('近くに敵がいて眠れません。拠点の中で待ちます')
        this.setCooldown('monsterMsg', 60 * 1000)
      }
      this.holdStill(8000)
      await sleep(5000)
    }
  }

  // ---- メインループ ----
  async loop () {
    await sleep(2000)
    while (this.running) {
      await this.waitUntilSafe()
      this.verifyBase()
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
        if (step) {
          await this.runStep(step)
        } else if (this.cooldownActive(this.routine.name)) {
          // やれることがない（すべて再挑戦待ち）→ その場で待つ
          this.holdStill(8000)
          await sleep(5000)
        } else {
          await this.runStep(this.routine)
        }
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
        this.say(`ベッド:${this.base.hasBed() ? '○' : '×'} チェスト:${this.base.hasChest() ? '○' : '×'} たいまつ:${this.base.hasTorch() ? '○' : '×'} かまど:${this.base.hasFurnace() ? '○' : '×'} 作業台:${this.base.hasTable() ? '○' : '×'} ドア:${this.base.hasDoor() ? '○' : '×'}`)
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
      } else if (cmd === '!forget') {
        // このワールドの記憶をリセットする（古い記憶は archive/ に残る）
        this.abortCurrent('記憶をリセット')
        this.memory.reset('!forget コマンド')
        this.setupWorldState()
        this.memory.journal('session', '記憶をリセット')
        this.say('このワールドの記憶をリセットしました。最初からやり直します')
      } else if (cmd === '!world') {
        const fp = this.memory.get('fingerprint', {})
        this.say(`ワールドID: ${this.memory.worldId}（経過時間 ${Math.round((fp.age || 0) / 24000)} 日）`)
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
