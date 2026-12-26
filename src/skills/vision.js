// 視覚：周りを見渡して「実際に見えている」ブロックを探す
//
// 見えている = 次の4つをすべて満たすブロック
//   1. 視野の中にある（向いている方向から一定の角度以内）
//   2. 目からそのブロックまで、間に遮るものがない（視線が通る）
//   3. 空気に触れている面がある（土の中に埋まっていない）
//   4. 暗すぎない（真っ暗な洞窟の奥は、近くでないと見えない）
const { Vec3 } = require('vec3')
const { sleep } = require('../util')

const HALF_FOV = (50 * Math.PI) / 180 // 見渡すときの1方向あたりの視野（半角）
const HEADINGS = 8 // 一周を8方向に分けて見る
const PITCHES = [0, -0.55] // 正面と、少し下

const SIDES = [
  new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)
]

function eyePos (bot) {
  return bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0)
}

function lookDir (yaw, pitch) {
  return new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch))
}

// 空気に触れている面のうち、一番明るい所の明るさ（データがなければ null）
function exposedLight (bot, pos) {
  let best = -1
  let exposed = false
  for (const s of SIDES) {
    const b = bot.blockAt(pos.plus(s))
    if (!b || (b.name !== 'air' && b.name !== 'cave_air')) continue
    exposed = true
    if (typeof b.light === 'number') {
      const night = (bot.time?.timeOfDay ?? 0) >= 13000 && (bot.time?.timeOfDay ?? 0) <= 23000
      const sky = typeof b.skyLight === 'number' ? (night ? b.skyLight - 11 : b.skyLight) : 0
      best = Math.max(best, b.light, sky)
    }
  }
  if (!exposed) return { exposed: false, light: null }
  return { exposed: true, light: best < 0 ? null : best }
}

// 視線が通るか：目からブロックの中心まで、途中で最初に当たるのがそのブロックか
function lineOfSight (bot, block) {
  if (typeof bot.canSeeBlock === 'function') {
    try { return bot.canSeeBlock(block) } catch (_) {}
  }
  const eye = eyePos(bot)
  const target = block.position.offset(0.5, 0.5, 0.5)
  const dir = target.minus(eye)
  const dist = dir.norm ? dir.norm() : Math.hypot(dir.x, dir.y, dir.z)
  const step = 0.25
  for (let t = step; t < dist; t += step) {
    const p = eye.offset(dir.x * t / dist, dir.y * t / dist, dir.z * t / dist).floored()
    if (p.equals(block.position)) return true
    const b = bot.blockAt(p)
    if (b && b.boundingBox === 'block' && !b.name.includes('glass')) return false
  }
  return true
}

function inCone (eye, look, pos) {
  const to = pos.offset(0.5, 0.5, 0.5).minus(eye)
  const len = Math.hypot(to.x, to.y, to.z)
  if (len < 1) return true
  const cos = (look.x * to.x + look.y * to.y + look.z * to.z) / len
  return cos >= Math.cos(HALF_FOV)
}

/**
 * その場で周りをぐるっと見渡し、見えている目標ブロックの座標を近い順に返す。
 * @param ids          探すブロックのID
 * @param maxDistance  見える距離（地上では遠くまで見える）
 */
async function lookAround (bot, ids, { maxDistance = 64, filter = () => true } = {}) {
  const candidates = bot.findBlocks({ matching: ids, maxDistance, count: 512 })
    .filter(filter)
  if (!candidates.length) return []

  const seen = new Map()
  const startYaw = bot.entity.yaw
  for (let i = 0; i < HEADINGS; i++) {
    const yaw = startYaw + (i * 2 * Math.PI) / HEADINGS
    for (const pitch of PITCHES) {
      try { await bot.look(yaw, pitch, true) } catch (_) {}
      await sleep(60)
      const eye = eyePos(bot)
      const look = lookDir(yaw, pitch)
      for (const pos of candidates) {
        const key = `${pos.x},${pos.y},${pos.z}`
        if (seen.has(key) || !inCone(eye, look, pos)) continue
        const { exposed, light } = exposedLight(bot, pos)
        if (!exposed) continue
        const dist = eye.distanceTo(pos.offset(0.5, 0.5, 0.5))
        if (light !== null && light <= 0 && dist > 8) continue // 暗くて見えない
        const block = bot.blockAt(pos)
        if (block && lineOfSight(bot, block)) seen.set(key, pos)
      }
    }
  }
  const me = bot.entity.position
  return [...seen.values()].sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
}

module.exports = { lookAround, lineOfSight, exposedLight }
