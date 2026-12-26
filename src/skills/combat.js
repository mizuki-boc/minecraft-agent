// 戦闘（反射）：攻撃されたら「戦うか逃げるか」を判断する
//
//   - 武器を持っていない           → 逃げる
//   - 体力が少ない                 → 逃げる
//   - 危険すぎる敵（クリーパー等） → 逃げる
//   - 武器の強さ・敵の数と体力から「勝てない」と見積もった → 逃げる
//   - それ以外                     → 一番強い武器で反撃する
//
// 戦っている途中で体力が減ったら、逃走に切り替える。
// 拠点が近ければ拠点に逃げ込み、遠ければ敵から離れる方向へ走る。
// 逃げ道がなく追い詰められたときだけ、素手でも反撃する。
//
// クリーパーだけは攻撃される前から見張り、7ブロック以内に近づいたら爆発する前に逃げる。
// （クリーパーは近づいてから約1.5秒で爆発し、爆発の範囲は数ブロック）
const EventEmitter = require('events')
const { goals } = require('mineflayer-pathfinder')
const { sleep, withTimeout, hasTool } = require('../util')

// 敵の強さの目安（Normal難易度）。hp: 体力、dps: 1秒あたりに受けるダメージの目安
// flee: true は武器に関係なく逃げる相手
const MOBS = {
  zombie: { hp: 20, dps: 2.5 },
  zombie_villager: { hp: 20, dps: 2.5 },
  husk: { hp: 20, dps: 2.5 },
  drowned: { hp: 20, dps: 2.5 },
  skeleton: { hp: 20, dps: 1.5 },
  stray: { hp: 20, dps: 1.5 },
  bogged: { hp: 16, dps: 1.5 },
  spider: { hp: 16, dps: 2 },
  cave_spider: { hp: 12, dps: 2.5 }, // 毒あり
  silverfish: { hp: 8, dps: 1 },
  slime: { hp: 16, dps: 2 },
  magma_cube: { hp: 16, dps: 3 },
  phantom: { hp: 20, dps: 2 },
  witch: { hp: 26, dps: 2 },
  pillager: { hp: 24, dps: 2 },
  blaze: { hp: 20, dps: 3 },
  hoglin: { hp: 40, dps: 4 },
  zoglin: { hp: 40, dps: 4 },
  creeper: { flee: true, why: 'クリーパーは爆発する' },
  enderman: { flee: true, why: 'エンダーマンは強すぎる' },
  vindicator: { flee: true, why: 'ヴィンディケーターは強すぎる' },
  evoker: { flee: true, why: 'エヴォーカーは強すぎる' },
  ravager: { flee: true, why: 'ラヴェジャーは強すぎる' },
  warden: { flee: true, why: 'ウォーデンには絶対に勝てない' },
  piglin_brute: { flee: true, why: 'ピグリンブルートは強すぎる' },
  wither_skeleton: { flee: true, why: 'ウィザースケルトンは強すぎる' },
  breeze: { flee: true, why: 'ブリーズは手に負えない' }
}
const DEFAULT_MOB = { hp: 20, dps: 2.5 }

// 武器ごとの1秒あたりのダメージ（攻撃力 × 攻撃速度）
const WEAPONS = {
  netherite_sword: 8 * 1.6,
  diamond_sword: 7 * 1.6,
  iron_sword: 6 * 1.6,
  stone_sword: 5 * 1.6,
  golden_sword: 4 * 1.6,
  wooden_sword: 4 * 1.6,
  netherite_axe: 10 * 1.0,
  diamond_axe: 9 * 1.0,
  iron_axe: 9 * 0.9,
  stone_axe: 9 * 0.8,
  wooden_axe: 7 * 0.8,
  golden_axe: 7 * 1.0
}

function isHostile (bot, e) {
  return !!e && e !== bot.entity && e.type !== 'player' &&
    (e.type === 'hostile' || e.name in MOBS)
}

function bestWeapon (bot) {
  let best = null
  for (const item of bot.inventory.items()) {
    const dps = WEAPONS[item.name]
    if (dps && (!best || dps > best.dps)) best = { item, dps }
  }
  return best
}

async function equipBestWeapon (bot) {
  const best = bestWeapon(bot)
  if (!best) return null
  if (bot.heldItem?.name !== best.item.name) {
    try { await bot.equip(best.item, 'hand') } catch (_) {}
  }
  return best.item.name
}

// 身につけている防具の数（ダメージを1つにつき約8%減らすとみなす）
function armorPieces (bot) {
  return [5, 6, 7, 8].filter(slot => bot.inventory.slots[slot]).length
}

class Combat extends EventEmitter {
  constructor (bot, config) {
    super()
    this.bot = bot
    this.config = config
    this.radius = config.counterAttackRadius
    this.fleeHealth = config.fleeHealth
    this.active = false
    this.mode = null // 'fight' | 'flee'
    this.engaging = false
    this.lastHealth = bot.health
    this.startedAt = 0

    bot.on('health', () => {
      const hurt = bot.health < this.lastHealth
      this.lastHealth = bot.health
      if (!hurt) return
      if (this.active && this.mode === 'fight' && bot.health <= this.fleeHealth) {
        // 戦っている途中で体力が減った → 逃走に切り替え
        this.flee(`体力が残り${Math.round(bot.health)}になった`)
      } else {
        this.onHurt()
      }
    })
    bot.on('entityHurt', (e) => { if (e === bot.entity) this.onHurt() })
    bot.on('stoppedAttacking', () => {
      if (this.active && this.mode === 'fight' && !this.engaging) this.onTargetDone()
    })
    bot.on('death', () => this.finish())

    // 戦闘が長引きすぎたときの保険
    this.watchdog = setInterval(() => {
      if (this.active && this.mode === 'fight' && Date.now() - this.startedAt > 60000) {
        this.bot.agent?.log('戦闘が長引いたので中断します')
        this.bot.pvp.stop()
        this.finish()
      }
    }, 2000)
    // クリーパーの見張り（攻撃される前に逃げる）
    this.creeperWatch = setInterval(() => this.checkCreepers(), 250)
    bot.once('end', () => { clearInterval(this.watchdog); clearInterval(this.creeperWatch) })
  }

  checkCreepers () {
    const bot = this.bot
    if (!bot.entity || bot.isSleeping || this.fleeing) return // すでに逃げている
    if (bot.agent?.base?.isInside()) return // 密閉した拠点の中なら外に出ない方が安全
    const me = bot.entity.position
    const creeper = bot.nearestEntity(e => e.name === 'creeper' && e.position.distanceTo(me) <= 7)
    if (!creeper) return
    const d = creeper.position.distanceTo(me)
    this.flee(`クリーパーが近づいてきた（${d.toFixed(1)}ブロック）`, creeper, { creeper })
  }

  get fleeing () { return this.active && this.mode === 'flee' }

  hostilesWithin (radius) {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities)
      .filter(e => isHostile(this.bot, e) && e.position.distanceTo(me) <= radius)
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
  }

  nearestHostile (radius) {
    return this.hostilesWithin(radius)[0] || null
  }

  /**
   * 戦うか逃げるかを決める。{ fight: boolean, reason: string } を返す。
   */
  assess (threats) {
    const bot = this.bot
    const weapon = bestWeapon(bot)
    if (!weapon) return { fight: false, reason: '武器を持っていない' }
    if (bot.health <= this.fleeHealth) return { fight: false, reason: `体力が残り${Math.round(bot.health)}しかない` }

    const scary = threats.find(e => MOBS[e.name]?.flee)
    if (scary) return { fight: false, reason: MOBS[scary.name].why }

    // 敵を1体ずつ倒すとして、倒しきるまでに受けるダメージを見積もる
    let elapsed = 0
    let damage = 0
    const stats = threats.map(e => MOBS[e.name] || DEFAULT_MOB)
    const remainingDps = (i) => stats.slice(i).reduce((s, m) => s + m.dps, 0)
    stats.forEach((m, i) => {
      const t = m.hp / weapon.dps
      damage += remainingDps(i) * t
      elapsed += t
    })
    damage *= 1 - 0.08 * armorPieces(bot)
    const margin = 4 // 勝ったあとに体力が少なくとも2ハート残ること
    if (damage >= bot.health - margin) {
      return { fight: false, reason: `${threats.length}体を相手に勝てそうにない（予想ダメージ ${Math.round(damage)}）` }
    }
    return { fight: true, reason: `${weapon.item.name} で勝てる見込み（予想ダメージ ${Math.round(damage)}）` }
  }

  onHurt () {
    if (this.active || this.bot.isSleeping) return
    const target = this.nearestHostile(this.radius)
    if (!target) return // 落下ダメージや空腹など
    // 近くにいる敵をまとめて評価（遠くのスケルトンだけなら、そのスケルトンだけ）
    const threats = this.hostilesWithin(10)
    if (!threats.includes(target)) threats.unshift(target)
    const decision = this.assess(threats)
    if (decision.fight) this.engage(target, decision.reason)
    else this.flee(decision.reason, target)
  }

  stopWork () {
    const bot = this.bot
    try { bot.collectBlock.cancelTask?.() } catch (_) {}
    try { bot.stopDigging() } catch (_) {}
    bot.pathfinder.setGoal(null)
  }

  async engage (target, reason = '') {
    const bot = this.bot
    this.active = true
    this.mode = 'fight'
    this.startedAt = Date.now()
    this.target = target
    this.emit('start', target, 'fight')
    bot.agent?.log(`${target.name} に攻撃された！反撃します`)
    if (reason) bot.agent?.log(`判断: ${reason}`, false)
    this.stopWork()

    this.engaging = true
    try {
      await equipBestWeapon(bot)
      await bot.pvp.attack(target)
    } catch (e) {
      bot.agent?.log(`攻撃エラー: ${e.message}`, false)
    } finally {
      this.engaging = false
    }
  }

  async onTargetDone () {
    await sleep(300)
    if (!this.active || this.mode !== 'fight' || this.bot.pvp.target) return
    // まだ近くに敵がいれば、もう一度戦うか逃げるかを判断する
    const threats = this.hostilesWithin(6)
    if (!threats.length) {
      this.bot.agent?.log('敵を撃退しました')
      this.finish()
      return
    }
    const decision = this.assess(threats)
    if (decision.fight) this.engage(threats[0], decision.reason)
    else this.flee(decision.reason, threats[0])
  }

  /**
   * 逃走。拠点が近く、出入口を掘れる道具があれば拠点に逃げ込む。
   * そうでなければ、敵から離れる方向へ最大15秒走る。
   */
  async flee (reason, target = null, { creeper = null } = {}) {
    const bot = this.bot
    const wasActive = this.active
    this.active = true
    this.mode = 'flee'
    this.fleeingFrom = creeper ? 'creeper' : 'enemy'
    this.startedAt = Date.now()
    if (!wasActive) this.emit('start', target || this.nearestHostile(16) || { name: '敵' }, 'flee')
    bot.agent?.log(`${reason}ので逃げます！`)
    try { bot.pvp.stop() } catch (_) {}
    this.stopWork()

    try {
      // クリーパーからは、拠点に入る時間（出入口を掘る間）も惜しいので、とにかく走って離れる
      if (creeper) {
        for (let i = 0; i < 32 && creeper.isValid !== false; i++) { // 最大8秒
          if (!bot.entities[creeper.id]) break // 爆発した or 消えた
          if (creeper.position.distanceTo(bot.entity.position) > 12) break
          bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(creeper, 14)), true)
          await sleep(250)
        }
        bot.pathfinder.setGoal(null)
        bot.agent?.log(bot.entities[creeper.id] ? 'クリーパーから離れました' : 'クリーパーをやり過ごしました')
        return
      }

      const base = bot.agent?.base
      const nearBase = base?.built && base.origin.distanceTo(bot.entity.position) < 40
      if (nearBase && hasTool(bot, 'pickaxe') && !base.isInside()) {
        try {
          await withTimeout(base.enter(), 30000, '拠点へ避難')
          bot.agent?.log('拠点に逃げ込みました')
          return
        } catch (_) {
          // 拠点に入れなかった → 走って逃げる
        }
      }
      if (base?.isInside()) return // すでに拠点の中なら安全

      let cornered = 0
      for (let i = 0; i < 30; i++) { // 0.5秒 × 30 = 最大15秒
        const nearest = this.nearestHostile(20)
        if (!nearest) break
        bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(nearest, 20)), true)
        await sleep(500)
        // 走っても距離が開かず、すぐ横で殴られ続けている → 追い詰められた
        cornered = nearest.position.distanceTo(bot.entity.position) < 2.5 ? cornered + 1 : 0
        if (cornered >= 8) {
          bot.agent?.log('逃げ切れない！やむを得ず反撃します')
          bot.pathfinder.setGoal(null)
          await this.engage(nearest, '追い詰められた')
          return
        }
      }
      bot.pathfinder.setGoal(null)
      if (!this.nearestHostile(12)) bot.agent?.log('逃げ切りました')
    } finally {
      this.fleeingFrom = null
      if (this.mode === 'flee') this.finish()
    }
  }

  finish () {
    if (!this.active) return
    this.active = false
    this.mode = null
    this.target = null
    this.emit('end')
  }
}

module.exports = { Combat, equipBestWeapon, bestWeapon, isHostile, MOBS }
