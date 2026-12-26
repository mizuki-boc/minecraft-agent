// 明るさの確保：暗い場所ではモンスターがわくので、たいまつを置く
//
// Minecraft 1.18 以降、ほとんどの敵モブは「ブロックの明るさが 0」の場所にわく。
// たいまつ（明るさ14）を 7〜8 ブロックおきに置けば、その周りには敵がわかない。
const { Vec3 } = require('vec3')
const { count, has } = require('../util')
const { placeAt, isAir, isSolid } = require('./build')

const TORCH_SPACING = 7 // これより近くにたいまつがあれば置かない

function isNightTime (bot) {
  const t = bot.time?.timeOfDay ?? 0
  return t >= 12542 && t <= 23459
}

/**
 * pos が「敵がわく暗さ」か。
 * 光のデータがあれば ブロックの明るさ 0 かつ（空が見えない or 夜）で判定。
 * なければ、真上が何かでふさがっている（地下）かどうかで判定する。
 */
function isDark (bot, pos) {
  const b = bot.blockAt(pos)
  if (!b) return false
  if (typeof b.light === 'number' && typeof b.skyLight === 'number') {
    if (b.light > 0) return false
    return b.skyLight === 0 || isNightTime(bot)
  }
  for (let y = 1; y <= 32; y++) {
    const above = bot.blockAt(pos.offset(0, y, 0))
    if (!above) break
    if (isSolid(above)) return true
  }
  return isNightTime(bot)
}

function torchNearby (bot, pos, radius = TORCH_SPACING) {
  const ids = ['torch', 'wall_torch'].map(n => bot.registry.blocksByName[n]?.id).filter(id => id !== undefined)
  return bot.findBlocks({ matching: ids, maxDistance: radius, count: 1, point: pos }).length > 0
}

// たいまつがなければ、手持ちの石炭（木炭）と棒でその場でクラフトする（作業台不要）
async function craftTorchesIfPossible (bot) {
  if (has(bot, 'torch')) return true
  const coal = has(bot, 'coal') ? 'coal' : has(bot, 'charcoal') ? 'charcoal' : null
  if (!coal) return false
  try {
    if (!has(bot, 'stick')) {
      const planks = bot.inventory.items().find(i => i.name.endsWith('_planks'))
      if (!planks) return false
      const r = bot.recipesFor(bot.registry.itemsByName.stick.id, null, 1, null)[0]
      if (!r) return false
      await bot.craft(r, 1, null)
    }
    const r = bot.recipesFor(bot.registry.itemsByName.torch.id, null, 1, null)[0]
    if (!r) return false
    await bot.craft(r, 1, null)
    return true
  } catch (_) {
    return false
  }
}

/**
 * 自分のまわりの床か壁にたいまつを置く。
 * 通り道をふさがないよう、まず自分の足元のすぐ後ろ側（来た方向）の床を選ぶ。
 */
async function placeTorchNearby (bot) {
  if (!(await craftTorchesIfPossible(bot))) return false
  const me = bot.entity.position.floored()
  const candidates = []
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      for (const dy of [0, 1, -1]) {
        if (dx === 0 && dz === 0 && dy !== -1) continue // 自分の体の位置
        const p = me.offset(dx, dy, dz)
        if (bot.agent?.base?.isProtected(p)) continue
        if (!isAir(bot.blockAt(p))) continue
        // 床に立てる or 横の壁に付けられる場所
        const floor = isSolid(bot.blockAt(p.offset(0, -1, 0)))
        const wall = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
          .some(d => isSolid(bot.blockAt(p.plus(d))))
        if (!floor && !wall) continue
        candidates.push({ p, score: Math.abs(dx) + Math.abs(dz) + (floor ? 0 : 0.5) + Math.abs(dy) })
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score)
  for (const { p } of candidates.slice(0, 6)) {
    try {
      await placeAt(bot, p, 'torch', { allowMove: false })
      return true
    } catch (_) { /* 次の候補 */ }
  }
  return false
}

/**
 * 暗ければたいまつを置く。置いたら true。
 * たいまつが作れないときは、1分に1回だけ知らせる。
 */
async function lightIfDark (bot) {
  const feet = bot.entity.position.floored()
  if (!isDark(bot, feet) || torchNearby(bot, feet)) return false
  if (!has(bot, 'torch') && !has(bot, 'coal') && !has(bot, 'charcoal')) {
    const agent = bot.agent
    if (agent && !agent.cooldownActive('noTorchMsg')) {
      agent.log('暗いのにたいまつがありません（石炭か木炭が必要です）', false)
      agent.setCooldown('noTorchMsg', 60 * 1000)
    }
    return false
  }
  const ok = await placeTorchNearby(bot)
  if (ok) bot.agent?.log(`暗いのでたいまつを置きました（残り ${count(bot, 'torch')} 本）`, false)
  return ok
}

module.exports = { isDark, torchNearby, placeTorchNearby, lightIfDark, craftTorchesIfPossible }
