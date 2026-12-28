// 採集系スキル：ブロック採掘、アイテム拾い、動物狩り
const { count, isLog, isFood, withTimeout, sleep } = require('../util')
const { goNear, explore } = require('./movement')
const { equipBestWeapon } = require('./combat')
const { isWet, isExposed } = require('./water')
const { lookAround } = require('./vision')
const { grabValuables, sweepRemaining } = require('./ores')
const { lavaNear } = require('./hazards')

// 狙ってよい場所か（拠点・危険地帯・水辺は除く）
// （拠点のまわり2ブロックと真下の地面は、拠点を支えているので掘らない）
// （溶岩から2ブロック以内の鉱石も狙わない：掘ると流れ込む・近づくと落ちる危険がある）
const allowed = (bot) => (p) =>
  !bot.agent?.base?.isNearBase(p) && !bot.agent?.isDangerZone(p) && !isWet(bot, p) && !lavaNear(bot, p, 2)

/**
 * 掘る候補の優先順位をつける。
 *  - 水に接しているブロックは候補から外す（水中の採掘は溺れる原因になる）
 *  - 以前溺れた・溶岩で死んだ場所の近くも外す
 *  - 空気に触れている（地表や洞窟の壁）ブロックを優先し、埋まっているものは後回し
 */
function rankCandidates (bot, positions) {
  const me = bot.entity.position
  return positions
    .filter(allowed(bot))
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
    afterEach = async () => {}, // 1つ掘るたびに呼ぶ（地下でたいまつを置く、など）
    useVision = true, // 周りを見渡して、見えているブロックを優先する
    visionDistance = 64, // 見える距離
    lookEveryMs = 15000 // 見渡す間隔
  } = opts
  const ids = blockNames
    .map(n => bot.registry.blocksByName[n]?.id)
    .filter(id => id !== undefined)

  // 資材は必ず拠点の外で集める（中から壁越しや床下を掘らない）
  if (bot.agent?.base?.isInside()) await bot.agent.base.leave()

  // 集めるものが「足場にも使うブロック」（丸石・土など）の場合、地下から地上へ戻るときに
  // パス探索が足場として積んで減ってしまう。その分（地上までの高さ＋余裕）を多めに集める
  const usedForEscape = SCAFFOLD_ITEMS.some(n => typeof itemMatch === 'function' ? itemMatch(n) : itemMatch === n)
  const startY = Math.floor(bot.entity.position.y)
  let reserveNoted = 0
  const climbReserve = () => {
    if (!usedForEscape) return 0
    const p = bot.entity.position
    const base = bot.agent?.base
    const surface = base?.origin?.y ?? (base?.surfaceY?.(Math.floor(p.x), Math.floor(p.z)) ?? startY - 1) + 1
    const depth = surface - Math.floor(p.y)
    return depth > 3 ? depth + 6 : 0
  }
  const goal = () => {
    const reserve = climbReserve()
    if (reserve > reserveNoted + 4) {
      bot.agent?.log(`地上に戻るときの足場用に、${label}を ${reserve} 個多めに集めます`, false)
      reserveNoted = reserve
    }
    return targetCount + reserve
  }

  let explored = 0
  let failures = 0
  let visible = []
  let lastLook = 0
  let announced = false
  const isTarget = (p) => ids.includes(bot.blockAt(p)?.type)
  const key = (p) => `${p.x},${p.y},${p.z}`

  while (count(bot, itemMatch) < goal()) {
    if (shouldStop()) return false

    // 定期的に周りを見渡し、実際に見えている目標を探す
    if (useVision && Date.now() - lastLook > lookEveryMs) {
      if (bot.agent) await bot.agent.waitUntilSafe()
      visible = await lookAround(bot, ids, { maxDistance: Math.max(maxDistance, visionDistance), filter: allowed(bot) })
      lastLook = Date.now()
      if (visible.length && !announced) {
        const v = visible[0]
        bot.agent?.log(`${label}が見えた！ (${v.x}, ${v.y}, ${v.z}) ${visible.length > 1 ? `ほか${visible.length - 1}個` : ''}`)
        announced = true
      }
    }
    visible = visible.filter(isTarget)

    // 見えているものを最優先。その後に、見えていない（埋まっている）候補
    const seen = new Set(visible.map(key))
    const hidden = rankCandidates(bot, bot.findBlocks({ matching: ids, maxDistance, count: 128 }))
      .filter(p => !seen.has(key(p)))
    const positions = [...visible, ...hidden].slice(0, batch)

    if (positions.length === 0) {
      if (explored >= exploreTries) throw new Error(`${label} が見つかりません`)
      explored++
      await explorer()
      lastLook = 0 // 移動したら見渡し直す
      await grabValuables(bot, { excludeIds: ids }) // 移動先で価値の高い鉱石が見えたら掘る
      continue
    }

    for (const pos of positions) {
      if (count(bot, itemMatch) >= goal() || shouldStop()) break
      if (useVision && Date.now() - lastLook > lookEveryMs) break // 見渡す時間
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
        await grabValuables(bot, { excludeIds: ids }) // 途中で価値の高い鉱石が見えたら掘る
      } catch (e) {
        if (bot.agent?.combat.active || bot.agent?.breath.active || bot.agent?.heat?.active) break // 反射で中断 → 失敗に数えない
        failures++
        bot.agent?.log(`採集失敗 (${label}): ${e.message}`, false)
        if (failures >= 6) throw new Error(`${label} の採集に何度も失敗しました`)
      }
    }
  }
  bot.agent?.log(`${label}: ${count(bot, itemMatch)} 個そろいました`)
  // 鉱石なら、必要数がそろっても近くに残っている分をすべて回収する
  if (blockNames.some(n => n.endsWith('_ore')) && !shouldStop()) {
    try { await sweepRemaining(bot, ids, label) } catch (e) {
      if (bot.agent?.combat.active) throw e
    }
  }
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
    { label: '石炭', maxDistance: 48, exploreTries: 1, visionDistance: 96 })

const mineIron = (bot, n) =>
  collectUntil(bot, ['iron_ore', 'deepslate_iron_ore'], 'raw_iron', n,
    { label: '鉄鉱石', maxDistance: 48, exploreTries: 1, visionDistance: 96 })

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

// 落ちているアイテムの中身（名前）。分からなければ null
function droppedName (e) {
  try { return e.getDroppedItem?.()?.name || null } catch (_) { return null }
}

/**
 * 壊したブロックなどから落ちたアイテムを、手に入るまで拾いに行く。
 * ブロックを壊した直後はアイテムがまだ出てきていないので、少し待ってから探す。
 * 溶岩に落ちた・遠くへ転がった、などで拾えなければあきらめる。
 * @returns 拾えたら true
 */
async function collectDrop (bot, itemName, around, timeoutMs = 10000) {
  const before = count(bot, itemName)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (count(bot, itemName) > before) return true
    const drop = bot.nearestEntity(e => {
      if (e.name !== 'item' || e.position.distanceTo(around) > 6) return false
      const n = droppedName(e)
      return n === null || n === itemName
    })
    if (!drop) {
      await sleep(250) // まだ出てきていない
      continue
    }
    try {
      await goNear(bot, drop.position.floored(), 0, 6000)
    } catch (_) {}
    await sleep(300)
  }
  return count(bot, itemName) > before
}

// パス探索が足場として積むブロック（agent.js の設定と同じ）
const SCAFFOLD_ITEMS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack']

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
  collectDrop,
  huntFood,
  collectUntil, gatherLogs, mineCobblestone, mineCoal, mineIron,
  pickupItems, killEntity, huntWool, woolColorWithAtLeast
}
