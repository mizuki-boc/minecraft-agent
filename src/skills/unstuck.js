// スタックからの脱出。段階的に強い手段を使う。
//   レベル1: 少し動く（ランダムな方向にジャンプしながら前進）
//   レベル2: 周りのブロックを掘って通り道を作る
//   レベル3: 少し離れた別の場所へ移動する
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { sleep, withTimeout } = require('../util')
const { digAt, isAir, isSolid } = require('./build')

const DIRS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
const LIQUIDS = new Set(['water', 'lava'])

function shuffle (arr) {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

function nearLiquid (bot, pos) {
  return [pos, pos.offset(0, 1, 0), ...DIRS.map(d => pos.plus(d))]
    .some(p => LIQUIDS.has(bot.blockAt(p)?.name))
}

async function wiggle (bot) {
  // 進もうとしていた方向（今向いている方向）を少しずらしてジャンプ前進。だめなら別の方向
  const yaw = bot.entity.yaw + (Math.random() - 0.5) * (Math.PI / 2)
  await bot.look(yaw, 0, true)
  bot.setControlState('forward', true)
  bot.setControlState('jump', true)
  await sleep(1200)
  bot.clearControlStates()
  // 反対側にも少し
  await bot.look(yaw + Math.PI, 0, true)
  bot.setControlState('back', true)
  await sleep(400)
  bot.clearControlStates()
}

// 4方向のうち、溶岩・水がなく拠点でもない方向に 2マス分（足・頭）掘って進む
async function digOut (bot) {
  const p = bot.entity.position.floored()
  // 頭上がふさがっていればまず頭上を
  const above = p.offset(0, 2, 0)
  if (isSolid(bot.blockAt(above)) && !bot.agent?.base?.isProtected(above) && !nearLiquid(bot, above)) {
    try { await digAt(bot, above) } catch (_) {}
  }
  for (const d of shuffle(DIRS)) {
    const feet = p.plus(d)
    const head = feet.offset(0, 1, 0)
    const floor = feet.offset(0, -1, 0)
    if ([feet, head].some(c => bot.agent?.base?.isProtected(c) || nearLiquid(bot, c))) continue
    // 2マス以上の落差がある方向には行かない
    if (!isSolid(bot.blockAt(floor)) && !isSolid(bot.blockAt(floor.offset(0, -1, 0)))) continue
    try {
      for (const c of [head, feet]) {
        if (!isAir(bot.blockAt(c))) await digAt(bot, c)
      }
      bot.pathfinder.setGoal(new goals.GoalBlock(feet.x, feet.y, feet.z))
      await sleep(1500)
      bot.pathfinder.setGoal(null)
      return true
    } catch (_) { /* 次の方向 */ }
  }
  return false
}

// 8〜16ブロック離れた、立てる場所へ移動
async function relocate (bot) {
  const p = bot.entity.position
  for (let i = 0; i < 6; i++) {
    const angle = Math.random() * Math.PI * 2
    const r = 8 + Math.random() * 8
    const x = Math.floor(p.x + Math.cos(angle) * r)
    const z = Math.floor(p.z + Math.sin(angle) * r)
    try {
      await withTimeout(bot.pathfinder.goto(new goals.GoalXZ(x, z)),
        20000, '移動', () => bot.pathfinder.setGoal(null))
      return true
    } catch (_) { /* 別の場所を試す */ }
  }
  return false
}

async function unstuck (bot, level) {
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
  try { bot.stopDigging() } catch (_) {}
  if (level <= 1) return wiggle(bot)
  if (level === 2) {
    const ok = await digOut(bot)
    if (!ok) await wiggle(bot)
    return
  }
  await relocate(bot)
}

module.exports = { unstuck }
