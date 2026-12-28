// 移動系スキル
const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const { withTimeout } = require('../util')

const { GoalNear, GoalBlock, GoalXZ } = goals

async function runGoal (bot, goal, label, timeoutMs = 90000) {
  // 戦闘中は移動指示を出さない（pvp の追跡ゴールを上書きしてしまうため）
  // ただし逃走中（拠点へ逃げ込むとき）は待たずに動く
  if (bot.agent && !bot.agent.combat.fleeing) await bot.agent.waitUntilSafe()
  await withTimeout(
    bot.pathfinder.goto(goal),
    timeoutMs,
    label,
    () => bot.pathfinder.setGoal(null)
  )
}

// pos の range ブロック以内まで移動
async function goNear (bot, pos, range = 2, timeoutMs) {
  if (bot.entity.position.distanceTo(pos.offset(0.5, 0, 0.5)) <= range + 0.5) return
  await runGoal(bot, new GoalNear(pos.x, pos.y, pos.z, range), `移動 ${fmt(pos)}`, timeoutMs)
}

// ちょうどそのブロックの上に立つ
async function goToBlock (bot, pos, timeoutMs) {
  const p = bot.entity.position
  if (Math.floor(p.x) === pos.x && Math.floor(p.y) === pos.y && Math.floor(p.z) === pos.z) return
  await runGoal(bot, new GoalBlock(pos.x, pos.y, pos.z), `移動 ${fmt(pos)}`, timeoutMs)
}

// ---- 地上の探索 ----

// (x, z) の地表のブロックを返す。チャンク未読み込みなら null
function surfaceBlock (bot, x, z) {
  const top = Math.min(Math.floor(bot.entity.position.y) + 24, 319)
  const bottom = Math.floor(bot.entity.position.y) - 32
  for (let y = top; y >= bottom; y--) {
    const b = bot.blockAt(new Vec3(x, y, z))
    if (!b) return null
    if (b.name === 'air' || b.name === 'cave_air') continue
    return b
  }
  return null
}

const isWaterSurface = (b) => !!b && (b.name === 'water' || b.name === 'kelp' || b.name === 'seagrass' ||
  b.name === 'tall_seagrass' || b.name === 'kelp_plant' || b.name === 'bubble_column' || b.name === 'ice')

/**
 * 探索先の方角を選ぶ。
 * 16方位それぞれについて、進む先の地表を 8 ブロックおきに調べ、
 *  - 陸地が続く方角を高く評価（海・川・湖は減点）
 *  - 最近行った場所の近くは減点（同じ所をうろうろしない）
 * 進む先は「その方角で一番遠い陸地の地点」にするので、海の上をゴールにしない。
 */
function chooseExploreTarget (bot, distance, history) {
  const p = bot.entity.position
  const candidates = []
  for (let i = 0; i < 16; i++) {
    const angle = (i / 16) * Math.PI * 2
    let score = 0
    let lastLand = null
    let waterRun = 0
    let blocked = false
    for (let d = 8; d <= distance; d += 8) {
      const x = Math.floor(p.x + Math.cos(angle) * d)
      const z = Math.floor(p.z + Math.sin(angle) * d)
      const b = surfaceBlock(bot, x, z)
      if (!b) continue // 未読み込み：評価しない
      if (b.name === 'lava' || b.name === 'magma_block') { blocked = true; break } // 溶岩の方へは行かない
      if (isWaterSurface(b)) {
        waterRun++
        score -= 2 + waterRun // 水が続くほど大きく減点（海）
      } else {
        score += 1
        if (waterRun <= 1) lastLand = { x, z, y: b.position.y } // 小川1マス程度は許容
        else break // 広い水域の向こうには行かない
      }
    }
    if (blocked || !lastLand) continue
    // 最近の探索先の近くは減点
    for (const h of history) {
      const dist = Math.hypot(h.x - lastLand.x, h.z - lastLand.z)
      if (dist < 32) score -= (32 - dist) / 4
    }
    score += Math.random() * 2 // 同点のときのばらつき
    candidates.push({ ...lastLand, score })
  }
  candidates.sort((a, b) => b.score - a.score)
  return candidates[0] || null
}

const exploreHistory = []

// 資源が見つからないときに、陸地を選んで探索する
async function explore (bot, distance = 48) {
  let target = chooseExploreTarget(bot, distance, exploreHistory)
  if (!target) {
    // 周りがすべて水 or 未読み込み：とりあえず近距離で再評価
    target = chooseExploreTarget(bot, 24, exploreHistory)
  }
  if (!target) {
    bot.agent?.log('陸地が見つからないので探索をあきらめます', false)
    throw new Error('探索先の陸地がありません')
  }
  exploreHistory.push({ x: target.x, z: target.z })
  if (exploreHistory.length > 12) exploreHistory.shift()
  bot.agent?.log(`周囲を探索します (${target.x}, ${target.z})`)
  try {
    await runGoal(bot, new GoalXZ(target.x, target.z), '探索', 60000)
  } catch (e) {
    // 探索は途中までで十分
  }
}

const fmt = (p) => `(${p.x}, ${p.y}, ${p.z})`

module.exports = { goNear, goToBlock, explore, chooseExploreTarget, surfaceBlock, fmt, runGoal }
