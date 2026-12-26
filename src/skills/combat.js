// 戦闘（反射）：攻撃されたら、近くの敵モブに反撃する
const EventEmitter = require('events')
const { sleep } = require('../util')

const HOSTILE_NAMES = new Set([
  'zombie', 'zombie_villager', 'husk', 'drowned', 'skeleton', 'stray', 'bogged',
  'spider', 'cave_spider', 'creeper', 'witch', 'slime', 'phantom', 'enderman',
  'silverfish', 'pillager', 'vindicator', 'evoker', 'ravager', 'breeze',
  'blaze', 'magma_cube', 'piglin_brute', 'hoglin', 'zoglin', 'wither_skeleton'
])

function isHostile (bot, e) {
  return !!e && e !== bot.entity && e.type !== 'player' &&
    (e.type === 'hostile' || HOSTILE_NAMES.has(e.name))
}

const WEAPONS = [
  'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe'
]

async function equipBestWeapon (bot) {
  for (const name of WEAPONS) {
    const item = bot.inventory.items().find(i => i.name === name)
    if (item) {
      if (bot.heldItem?.name !== name) {
        try { await bot.equip(item, 'hand') } catch (_) {}
      }
      return name
    }
  }
  return null
}

class Combat extends EventEmitter {
  constructor (bot, config) {
    super()
    this.bot = bot
    this.radius = config.counterAttackRadius
    this.active = false
    this.engaging = false
    this.lastHealth = bot.health
    this.startedAt = 0

    bot.on('health', () => {
      if (bot.health < this.lastHealth) this.onHurt()
      this.lastHealth = bot.health
    })
    bot.on('entityHurt', (e) => { if (e === bot.entity) this.onHurt() })
    bot.on('stoppedAttacking', () => {
      if (this.active && !this.engaging) this.onTargetDone()
    })
    bot.on('death', () => this.finish())

    // 戦闘が長引きすぎたときの保険
    this.watchdog = setInterval(() => {
      if (this.active && Date.now() - this.startedAt > 60000) {
        this.bot.agent?.log('戦闘が長引いたので中断します')
        this.bot.pvp.stop()
        this.finish()
      }
    }, 2000)
    bot.once('end', () => clearInterval(this.watchdog))
  }

  nearestHostile (radius) {
    return this.bot.nearestEntity(e =>
      isHostile(this.bot, e) &&
      e.position.distanceTo(this.bot.entity.position) <= radius)
  }

  onHurt () {
    if (this.active) return
    const target = this.nearestHostile(this.radius)
    if (!target) return // 落下ダメージや空腹など
    this.engage(target)
  }

  async engage (target) {
    const bot = this.bot
    this.active = true
    this.startedAt = Date.now()
    this.target = target
    this.emit('start', target)
    bot.agent?.log(`${target.name} に攻撃された！反撃します`)

    // 進行中の作業を止める
    try { bot.collectBlock.cancelTask?.() } catch (_) {}
    try { bot.stopDigging() } catch (_) {}
    bot.pathfinder.setGoal(null)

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
    if (!this.active || this.bot.pvp.target) return
    // まだ近くに敵がいれば続けて戦う
    const next = this.nearestHostile(6)
    if (next) {
      this.engage(next)
    } else {
      this.bot.agent?.log('敵を撃退しました')
      this.finish()
    }
  }

  finish () {
    if (!this.active) return
    this.active = false
    this.target = null
    this.emit('end')
  }
}

module.exports = { Combat, equipBestWeapon, isHostile }
