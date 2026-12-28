// ブロックの設置と破壊の基本操作
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { findItem, sleep, isBuildBlock } = require('../util')
const { goNear, runGoal } = require('./movement')

const REACH = 4.3 // これより遠いブロックには手が届かないとみなす
// 足場に使えるブロック
const isScaffold = (n) => isBuildBlock(n) || n === 'dirt' || n === 'netherrack' || n === 'cobblestone'

// 置く場所の「隣」として使うブロックを探す順番（下から優先）
const FACES = [
  new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
  new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)
]
// 右クリックで GUI が開くブロックは足場にしない
const INTERACTIVE = ['chest', 'bed', 'crafting_table', 'furnace', 'door', 'barrel', 'gate', 'button', 'lever', 'anvil', 'table']

const isAir = (b) => !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air'
const isLiquid = (b) => !!b && (b.name === 'water' || b.name === 'lava')
const isSolid = (b) => !!b && b.boundingBox === 'block'
const isInteractive = (b) => !!b && INTERACTIVE.some(k => b.name.includes(k))

function reach (bot, pos) {
  return bot.entity.position.offset(0, 1.62, 0).distanceTo(pos.offset(0.5, 0.5, 0.5))
}

function occupiedByBot (bot, pos) {
  const p = bot.entity.position.floored()
  return pos.x === p.x && pos.z === p.z && (pos.y === p.y || pos.y === p.y + 1)
}

/**
 * pos に手が届くところまで近づく。
 *  1. パス探索で「そのブロックが見えて手が届く位置」へ（必要ならパス探索が足場を積む）
 *  2. それでも届かず、目標が頭より上にあるなら、真下にブロックを積んで登る（ピラー）
 * 積んだ足場の座標を返す（作業のあとで降りて片付けるため）。届かなければ例外。
 */
async function ensureReach (bot, pos) {
  if (reach(bot, pos) <= REACH) return []
  try {
    if (goals.GoalLookAtBlock) {
      await runGoal(bot, new goals.GoalLookAtBlock(pos, bot.world, { reach: 4 }), '近づく', 30000)
    } else {
      await goNear(bot, pos, 2, 30000)
    }
  } catch (_) { /* 次の手段へ */ }
  if (reach(bot, pos) <= REACH) return []

  // 高い所にあるブロック → 真下に近づいてから足場を積んで登る
  if (pos.y + 0.5 > bot.entity.position.y + 1.62) {
    const horiz = Math.hypot(pos.x + 0.5 - bot.entity.position.x, pos.z + 0.5 - bot.entity.position.z)
    if (horiz > 2.5) {
      try { await goNear(bot, new Vec3(pos.x, Math.floor(bot.entity.position.y), pos.z), 2, 30000) } catch (_) {}
    }
    const pillar = await pillarUp(bot, pos)
    if (reach(bot, pos) <= REACH + 0.2) return pillar
    await pillarDown(bot, pillar)
  }
  throw new Error(`(${pos.x}, ${pos.y}, ${pos.z}) に手が届きません`)
}

// 真下にブロックを積んで1段ずつ登る（目標に手が届くまで、最大12段）
async function pillarUp (bot, target) {
  const placed = []
  for (let i = 0; i < 12 && reach(bot, target) > REACH - 0.3; i++) {
    const item = findItem(bot, isScaffold)
    if (!item) {
      bot.agent?.log('足場にするブロック（丸石・土）がありません', false)
      break
    }
    const start = bot.entity.position.floored()
    // 頭上がふさがっていたら掘る（目標そのもの・拠点は除く）
    const overHead = start.offset(0, 2, 0)
    const ob = bot.blockAt(overHead)
    if (isSolid(ob)) {
      if (overHead.equals(target) || bot.agent?.base?.isProtected(overHead)) break
      await bot.dig(ob, true)
    }
    await bot.equip(item, 'hand')
    await bot.look(bot.entity.yaw, -Math.PI / 2, true) // 真下を見る
    bot.setControlState('jump', true)
    for (let t = 0; t < 20 && bot.entity.position.y < start.y + 1; t++) await sleep(50)
    try {
      await bot.placeBlock(bot.blockAt(start.offset(0, -1, 0)), new Vec3(0, 1, 0))
    } catch (_) {}
    bot.setControlState('jump', false)
    await sleep(350)
    if (isSolid(bot.blockAt(start)) && bot.entity.position.y >= start.y + 0.9) {
      placed.push(start)
    } else {
      break // 積めなかった
    }
  }
  if (placed.length) bot.agent?.log(`手が届かないので足場を${placed.length}段積みました`, false)
  return placed
}

// 積んだ足場を上から壊しながら降りる
async function pillarDown (bot, placed) {
  for (const p of [...placed].reverse()) {
    const b = bot.blockAt(p)
    if (!isSolid(b)) continue
    try {
      await bot.dig(b, true)
      await sleep(400) // 落ちるのを待つ
    } catch (_) { break }
  }
}

// 隣（上下左右前後）に溶岩があるか。掘ると流れ込んでくる
function lavaTouching (bot, pos) {
  return FACES.some(f => bot.blockAt(pos.plus(f))?.name === 'lava')
}

// ブロックを壊す（手の届く所まで近づき、適切な道具に持ち替えてから）
async function digAt (bot, pos) {
  const block = bot.blockAt(pos)
  if (isAir(block) || isLiquid(block)) return
  if (lavaTouching(bot, pos)) throw new Error(`(${pos.x}, ${pos.y}, ${pos.z}) は溶岩に接しているので掘りません`)
  const pillar = await ensureReach(bot, pos)
  try {
    const fresh = bot.blockAt(pos)
    if (isAir(fresh) || isLiquid(fresh)) return
    try { await bot.tool.equipForBlock(fresh, {}) } catch (_) {}
    await bot.dig(fresh, true)
  } finally {
    if (pillar.length) await pillarDown(bot, pillar)
  }
}

/**
 * pos にブロックを置く。itemMatch はアイテム名か判定関数。
 * すでに固体ブロックがあれば何もしない。
 */
async function placeAt (bot, pos, itemMatch, { allowMove = true } = {}) {
  const current = bot.blockAt(pos)
  if (isSolid(current)) return false
  if (!isAir(current) && !isLiquid(current)) await digAt(bot, pos) // 草花などを除去
  if (occupiedByBot(bot, pos)) throw new Error('自分が立っている場所には置けません')

  const item = findItem(bot, itemMatch)
  if (!item) throw new Error(`置くブロックがありません (${typeof itemMatch === 'string' ? itemMatch : '建材'})`)
  let pillar = []
  if (allowMove && reach(bot, pos) > REACH) pillar = await ensureReach(bot, pos)
  try {
    return await placeAgainst(bot, pos, item)
  } finally {
    if (pillar.length) await pillarDown(bot, pillar)
  }
}

async function placeAgainst (bot, pos, item) {
  for (const f of FACES) {
    const ref = bot.blockAt(pos.plus(f))
    if (!isSolid(ref) || isInteractive(ref)) continue
    const face = f.scaled(-1)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await bot.equip(item, 'hand')
        await bot.placeBlock(ref, face)
        return true
      } catch (e) {
        if (isSolid(bot.blockAt(pos)) || !isAir(bot.blockAt(pos))) return true // 実は置けていた
        await sleep(250)
      }
    }
  }
  throw new Error(`(${pos.x}, ${pos.y}, ${pos.z}) に置けませんでした`)
}

// 自分の周りの空いている床にアイテム（作業台など）を置き、その座標を返す
async function placeNearby (bot, itemName) {
  const base = bot.entity.position.floored()
  for (let r = 1; r <= 3; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
        for (const dy of [0, -1, 1]) {
          const pos = base.offset(dx, dy, dz)
          if (bot.agent?.base?.isProtected(pos)) continue
          if (!isAir(bot.blockAt(pos))) continue
          if (bot.agent?.base?.isNearBase(pos) && !bot.agent.base.isInside()) continue // 拠点の壁ぎわには置かない
          if (!isSolid(bot.blockAt(pos.offset(0, -1, 0)))) continue
          if (occupiedByBot(bot, pos)) continue
          try {
            await placeAt(bot, pos, itemName, { allowMove: false })
            return pos
          } catch (_) { /* 次の候補へ */ }
        }
      }
    }
  }
  throw new Error(`${itemName} を置く場所がありません`)
}

module.exports = { placeAt, digAt, placeNearby, ensureReach, isAir, isSolid, isLiquid, reach }
