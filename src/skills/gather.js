// 採集系スキル：ブロック採掘、アイテム拾い、動物狩り
const { count, isLog, isFood, withTimeout, sleep } = require('../util')
const { goNear, explore } = require('./movement')
const { equipBestWeapon } = require('./combat')
const { isWet, isExposed } = require('./water')

/**
 * 掘る候補の優先順位をつける。
 *  - 水に接しているブロックは候補から外す（水中の採掘は溺れる原因になる）
 *  - 以前溺れた・溶岩で死んだ場所の近くも外す
 *  - 空気に触れている（地表や洞窟の壁）ブロックを優先し、埋まっているものは後回し
 */
function rankCandidates (bot, positions) {
  const me = bot.entity.position
  return positions
    .filter(p => !bot.agent?.base?.isProtected(p))
    .filter(p => !bot.agent?.isDangerZone(p))
    .filter(p => !isWet(bot, p))
    .map(p => ({ p, score: p.distanceTo(me) + (isExposed(bot, p) ? 0 : 12) + Math.max(0, me.y - p.y - 4) * 0.5 }))
    .sort((a, b) => a.score - b.score)
    .map(c => c.p)
}

/**
 * 指定ブロックを掘って、目的のアイテムが targetCount 個になるまで集める。
 * @param blockNames 掘るブロック名の配列（例: ['stone', 'deepslate']）
 * @param itemMatch  数える対象のアイテム名 or 判定関数（例: 'cobblestone'）
 */
async function collectUntil (bot, blockNames, itemMatch, targetCount, opts = {}) {
  const {
    maxDistance = 64, batch = 6, exploreTries = 4, label = blockNames[0],
    explorer = () => explore(bot), // 見つからないときの探し方（地下では別の方法を渡す）
    shouldStop = () => false, // 遠征の時間切れなど、途中でやめる条件
    afterEach = async () => {} // 1つ掘るたびに呼ぶ（地下でたいまつを置く、など）
  } = opts
  const ids = blockNames
    .map(n => bot.registry.blocksByName[n]?.id)
    .filter(id => id !== undefined)

  let explored = 0
  let failures = 0
  while (count(bot, itemMatch) < targetCount) {
    if (shouldStop()) return false
    const positions = rankCandidates(bot, bot.findBlocks({ matching: ids, maxDistance, count: 128 }))
      .slice(0, batch)

    if (positions.length === 0) {
      if (explored >= exploreTries) throw new Error(`${label} が見つかりません`)
      explored++
      await explorer()
      continue
    }

    for (const pos of positions) {
      if (count(bot, itemMatch) >= targetCount || shouldStop()) break
      const block = bot.blockAt(pos)
      if (!block || !ids.includes(block.type)) continue
      if (bot.agent) await bot.agent.waitUntilSafe()
      if (isWet(bot, pos)) continue // 待っている間に水が流れ込んだ
      try {
        await withTimeout(
          bot.collectBlock.collect(block, { ignoreNoPath: true }),
          60000, `採集 ${label}`,
          () => { bot.pathfinder.setGoal(null); bot.collectBlock.cancelTask?.() }
        )
        failures = 0
        await afterEach()
      } catch (e) {
        if (bot.agent?.combat.active || bot.agent?.breath.active) break // 戦闘・息継ぎで中断 → 失敗に数えない
        failures++
        bot.agent?.log(`採集失敗 (${label}): ${e.message}`, false)
        if (failures >= 6) throw new Error(`${label} の採集に何度も失敗しました`)
      }
    }
  }
  bot.agent?.log(`${label}: ${count(bot, itemMatch)} 個そろいました`)
  return true
}

const gatherLogs = (bot, n) => {
  const logBlocks = Object.keys(bot.registry.blocksByName).filter(isLog)
  return collectUntil(bot, logBlocks, isLog, n, { label: '原木', maxDistance: 64 })
}

const mineCobblestone = (bot, n) =>
  collectUntil(bot, ['stone', 'deepslate'],
    (name) => name === 'cobblestone' || name === 'cobbled_deepslate',
    n, { label: '丸石', batch: 10 })

const mineCoal = (bot, n) =>
  collectUntil(bot, ['coal_ore', 'deepslate_coal_ore'], 'coal', n,
    { label: '石炭', maxDistance: 48, exploreTries: 1 })

const mineIron = (bot, n) =>
  collectUntil(bot, ['iron_ore', 'deepslate_iron_ore'], 'raw_iron', n,
    { label: '鉄鉱石', maxDistance: 48, exploreTries: 1 })

// 周囲に落ちているアイテムを拾う
async function pickupItems (bot, radius = 8) {
  for (let i = 0; i < 6; i++) {
    const drop = bot.nearestEntity(e =>
      e.name === 'item' && e.position.distanceTo(bot.entity.position) <= radius)
    if (!drop) return
    try {
      await goNear(bot, drop.position.floored(), 0, 15000)
      await sleep(300)
    } catch (_) {
      return
    }
  }
}

// エンティティを倒すまで攻撃する（狩り用）
async function killEntity (bot, entity, timeoutMs = 30000) {
  if (bot.agent) await bot.agent.waitUntilSafe()
  await equipBestWeapon(bot)
  await new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      bot.removeListener('stoppedAttacking', done)
      bot.removeListener('entityGone', onGone)
      resolve()
    }
    const onGone = (e) => { if (e.id === entity.id) done() }
    const timer = setTimeout(() => { bot.pvp.stop(); done() }, timeoutMs)
    bot.on('stoppedAttacking', done)
    bot.on('entityGone', onGone)
    bot.pvp.attack(entity)
  })
}

// 同じ色の羊毛を n 個持っていれば、その色名を返す
function woolColorWithAtLeast (bot, n) {
  const counts = {}
  for (const item of bot.inventory.items()) {
    if (item.name.endsWith('_wool')) {
      const color = item.name.replace(/_wool$/, '')
      counts[color] = (counts[color] || 0) + item.count
    }
  }
  return Object.keys(counts).find(c => counts[c] >= n) || null
}

// 羊を狩ってベッド用の羊毛を集める
async function huntWool (bot, n = 3) {
  let explored = 0
  while (!woolColorWithAtLeast(bot, n)) {
    const sheep = bot.nearestEntity(e =>
      e.name === 'sheep' && e.position.distanceTo(bot.entity.position) < 64)
    if (!sheep) {
      if (explored >= 6) throw new Error('羊が見つかりません')
      explored++
      await explore(bot, 64)
      continue
    }
    bot.agent?.log('羊を狩って羊毛を集めます')
    await killEntity(bot, sheep)
    await sleep(500)
    await pickupItems(bot, 10)
  }
  return woolColorWithAtLeast(bot, n)
}

// 動物を狩って食料を集める（遠征前の準備）
const FOOD_ANIMALS = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom'])
async function huntFood (bot, n) {
  let explored = 0
  while (count(bot, isFood) < n) {
    const animal = bot.nearestEntity(e =>
      FOOD_ANIMALS.has(e.name) && e.position.distanceTo(bot.entity.position) < 48)
    if (!animal) {
      if (explored >= 4) throw new Error('食料になる動物が見つかりません')
      explored++
      await explore(bot, 48)
      continue
    }
    bot.agent?.log(`食料のために ${animal.name} を狩ります`, false)
    await killEntity(bot, animal)
    await sleep(500)
    await pickupItems(bot, 10)
  }
}

module.exports = {
  huntFood,
  collectUntil, gatherLogs, mineCobblestone, mineCoal, mineIron,
  pickupItems, killEntity, huntWool, woolColorWithAtLeast
}
