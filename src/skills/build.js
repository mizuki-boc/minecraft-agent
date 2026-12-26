// ブロックの設置と破壊の基本操作
const { Vec3 } = require('vec3')
const { findItem, sleep } = require('../util')
const { goNear } = require('./movement')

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

// ブロックを壊す（適切な道具に持ち替えてから）
async function digAt (bot, pos) {
  const block = bot.blockAt(pos)
  if (isAir(block) || isLiquid(block)) return
  if (reach(bot, pos) > 4.3) await goNear(bot, pos, 2)
  const fresh = bot.blockAt(pos)
  if (isAir(fresh) || isLiquid(fresh)) return
  try { await bot.tool.equipForBlock(fresh, {}) } catch (_) {}
  await bot.dig(fresh, true)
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
  if (allowMove && reach(bot, pos) > 4.3) await goNear(bot, pos, 3)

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

module.exports = { placeAt, digAt, placeNearby, isAir, isSolid, isLiquid, reach }
