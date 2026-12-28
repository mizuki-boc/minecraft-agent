// 溶岩・マグマブロックの回避
//
//   - 溶岩の近くのブロックは掘らない（掘ると溶岩が流れ込む）
//   - 溶岩の近くの鉱石は狙わない
//   - パス探索で、マグマブロックの上と溶岩のそばを通らない
//   - 溶岩に入った・マグマブロックに乗った・燃えている → 作業を止めてすぐ安全な場所へ逃げる
const EventEmitter = require('events')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { sleep } = require('../util')

const HOT = new Set(['lava', 'magma_block', 'fire', 'soul_fire', 'campfire', 'soul_campfire'])
const isHot = (b) => !!b && HOT.has(b.name)

// pos のまわり（立方体 r）に溶岩があるか。上方向は r+1 まで見る（上から流れてくるため）
function lavaNear (bot, pos, r = 1) {
  for (let dx = -r; dx <= r; dx++) {
    for (let dz = -r; dz <= r; dz++) {
      for (let dy = -r; dy <= r + 1; dy++) {
        if (bot.blockAt(pos.offset(dx, dy, dz))?.name === 'lava') return true
      }
    }
  }
  return false
}

// 足元・体が熱いものに触れているか
function touchingHeat (bot) {
  const p = bot.entity.position
  const feet = p.floored()
  if (bot.entity.isInLava) return 'lava'
  if (isHot(bot.blockAt(feet)) || isHot(bot.blockAt(feet.offset(0, 1, 0)))) return 'lava'
  // マグマブロックの上（足元のすぐ下）
  const below = bot.blockAt(new Vec3(feet.x, Math.floor(p.y - 0.2), feet.z))
  if (below?.name === 'magma_block') return 'magma'
  return null
}

/**
 * 熱さからの回避の反射。溶岩・マグマ・火に触れたら作業を止めて安全な場所へ移る。
 * active の間、エージェントは他の作業を待つ。
 */
class Heat extends EventEmitter {
  constructor (bot) {
    super()
    this.bot = bot
    this.active = false
    this.lastStart = 0
    this.timer = setInterval(() => {
      if (this.active || !bot.entity) return
      const hot = touchingHeat(bot)
      if (hot) this.escape(hot).catch(() => {})
    }, 200)
    bot.once('end', () => clearInterval(this.timer))
  }

  async escape (what) {
    const bot = this.bot
    this.active = true
    this.lastStart = Date.now()
    this.emit('start')
    bot.agent?.log(what === 'magma' ? 'マグマブロックの上です！離れます' : '熱い！溶岩から離れます')
    try { bot.collectBlock.cancelTask?.() } catch (_) {}
    try { bot.stopDigging() } catch (_) {}
    bot.pathfinder.setGoal(null)
    try {
      const safe = this.findSafeSpot()
      if (safe) {
        bot.pathfinder.setGoal(new goals.GoalBlock(safe.x, safe.y, safe.z))
        for (let i = 0; i < 30 && touchingHeat(bot); i++) await sleep(100)
        await sleep(300)
        bot.pathfinder.setGoal(null)
      } else {
        // 逃げ場が見つからない → とにかく跳んで前へ
        bot.setControlState('jump', true)
        bot.setControlState('forward', true)
        await sleep(800)
        bot.clearControlStates()
      }
      if (what === 'lava') bot.agent?.addDangerZone(bot.entity.position, 'lava')
    } finally {
      this.active = false
      this.emit('end')
    }
  }

  // 近くの「立っても安全な場所」: 足元が熱くない固体、上2マスが空気、まわりに溶岩がない
  findSafeSpot () {
    const bot = this.bot
    const block = bot.findBlock({
      matching: (b) => b.boundingBox === 'block' && !isHot(b),
      maxDistance: 10,
      useExtraInfo: (b) => {
        const a1 = bot.blockAt(b.position.offset(0, 1, 0))
        const a2 = bot.blockAt(b.position.offset(0, 2, 0))
        return a1?.name === 'air' && a2?.name === 'air' && !lavaNear(bot, b.position.offset(0, 1, 0), 1)
      }
    })
    return block ? block.position.offset(0, 1, 0) : null
  }
}

module.exports = { Heat, lavaNear, touchingHeat, isHot }
