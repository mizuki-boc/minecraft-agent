// 水まわりの判定と「溺れそうになったら浮上する」反射
const EventEmitter = require('events')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { sleep } = require('../util')

const WATER = new Set(['water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'])
const isWater = (b) => !!b && (WATER.has(b.name) || b.getProperties?.().waterlogged === true)

const SIDES = [
  new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)
]

// 水に接しているブロックか（上・横・下のどこかが水、または上方2マス以内に水）
function isWet (bot, pos) {
  for (const s of SIDES) {
    if (isWater(bot.blockAt(pos.plus(s)))) return true
  }
  return isWater(bot.blockAt(pos.offset(0, 2, 0)))
}

// 空気に触れているブロックか（地表や洞窟の壁など、掘り進まずに届く）
function isExposed (bot, pos) {
  return SIDES.some(s => {
    const b = bot.blockAt(pos.plus(s))
    return b && (b.name === 'air' || b.name === 'cave_air')
  })
}

/**
 * 息継ぎの反射。水中で酸素が減ったら作業を止めて浮上し、近くの陸に上がる。
 * active の間、エージェントは他の作業を待つ。
 */
class Breath extends EventEmitter {
  constructor (bot) {
    super()
    this.bot = bot
    this.active = false
    this.lastStart = 0
    bot.on('breath', () => {
      if (!this.active && bot.oxygenLevel !== undefined && bot.oxygenLevel <= 10 && bot.entity.isInWater) {
        this.surface().catch(() => {})
      }
    })
  }

  async surface () {
    const bot = this.bot
    this.active = true
    this.lastStart = Date.now()
    this.emit('start')
    bot.agent?.log('息が苦しい！水面に上がります')
    try { bot.collectBlock.cancelTask?.() } catch (_) {}
    try { bot.stopDigging() } catch (_) {}
    bot.pathfinder.setGoal(null)
    try {
      // まず真上に泳ぐ
      bot.setControlState('jump', true)
      for (let i = 0; i < 20 && bot.entity.isInWater && bot.oxygenLevel < 20; i++) {
        await sleep(250)
        if (!this.headUnderwater()) break
      }
      // それでも上がれない（天井がある等）、または水面にいる → 近くの陸地へ
      const land = this.findLand()
      if (land) {
        bot.pathfinder.setGoal(new goals.GoalBlock(land.x, land.y, land.z))
        for (let i = 0; i < 40 && bot.entity.isInWater; i++) await sleep(250)
        bot.pathfinder.setGoal(null)
      }
    } finally {
      bot.setControlState('jump', false)
      this.active = false
      this.emit('end')
    }
  }

  headUnderwater () {
    const head = this.bot.entity.position.offset(0, 1.6, 0).floored()
    return isWater(this.bot.blockAt(head))
  }

  // 近くの「立てる陸地」（足元が固体で、その上2マスが空気、水に接していない）
  findLand () {
    const bot = this.bot
    const block = bot.findBlock({
      matching: (b) => b.boundingBox === 'block' && !isWater(b),
      maxDistance: 16,
      useExtraInfo: (b) => {
        const a1 = bot.blockAt(b.position.offset(0, 1, 0))
        const a2 = bot.blockAt(b.position.offset(0, 2, 0))
        return a1 && a2 && a1.name === 'air' && a2.name === 'air' && !isWater(bot.blockAt(b.position.offset(1, 1, 0))) &&
          !isWater(bot.blockAt(b.position.offset(-1, 1, 0))) && !isWater(bot.blockAt(b.position.offset(0, 1, 1))) &&
          !isWater(bot.blockAt(b.position.offset(0, 1, -1)))
      }
    })
    return block ? block.position.offset(0, 1, 0) : null
  }
}

module.exports = { Breath, isWater, isWet, isExposed }
