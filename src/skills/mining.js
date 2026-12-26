// 地下採掘：階段掘りで目標の高さまで下り、トンネルを掘りながら鉱石を探す。
//
// - 掘る前に周囲の溶岩・水を確認し、隣接していたら別の方向に切り替える
// - 足元に穴があれば丸石で埋めてから進む
// - 階段の一番下の座標を覚えておき、次回の遠征ではそこから再開する
const { Vec3 } = require('vec3')
const { sleep, isBuildBlock } = require('../util')
const { goToBlock } = require('./movement')
const { digAt, placeAt, isAir, isSolid } = require('./build')
const { collectUntil } = require('./gather')
const { lightIfDark } = require('./light')
const { grabValuables } = require('./ores')

// 暗い地下で長くいる場所なので、たいまつで明るくしてから進む（失敗しても作業は続ける）。
// あわせて、トンネルの壁に見えた価値の高い鉱石をついでに掘る
async function keepLit (bot) {
  try { await lightIfDark(bot) } catch (_) {}
  try { await grabValuables(bot, { radius: 8 }) } catch (e) {
    if (bot.agent?.combat.active) throw e
  }
}

// 北・東・南・西
const DIRS = [new Vec3(0, 0, -1), new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0)]
const NEIGHBORS = [
  new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)
]
const LIQUIDS = new Set(['lava', 'water', 'bubble_column'])

class MineDanger extends Error {}

function liquidAround (bot, pos) {
  for (const f of NEIGHBORS) {
    const b = bot.blockAt(pos.plus(f))
    if (b && LIQUIDS.has(b.name)) return b.name
  }
  return null
}

// 液体の隣でなければ掘る。砂利・砂が落ちてきたら掘り直す。
async function digSafe (bot, pos) {
  for (let i = 0; i < 8; i++) {
    const b = bot.blockAt(pos)
    if (!b) throw new MineDanger('未読み込みの場所です')
    if (isAir(b)) return
    if (LIQUIDS.has(b.name)) throw new MineDanger(`${b.name} があります`)
    const liquid = liquidAround(bot, pos)
    if (liquid) throw new MineDanger(`${liquid} が近くにあります`)
    await digAt(bot, pos)
    await sleep(150)
  }
  throw new MineDanger('掘っても埋まります（砂利の柱？）')
}

// 足場がなければ丸石で埋める
async function ensureFloor (bot, pos) {
  const b = bot.blockAt(pos)
  if (isSolid(b)) return
  if (b && b.name === 'lava') throw new MineDanger('足元が溶岩です')
  try {
    await placeAt(bot, pos, isBuildBlock, { allowMove: false })
  } catch (e) {
    throw new MineDanger(`足場を作れません: ${e.message}`)
  }
}

// 1段下りる：前方の 頭・足・一段下 を掘って移動
async function stairStep (bot, dir) {
  const cur = bot.entity.position.floored()
  const f = cur.plus(dir)
  await digSafe(bot, f.offset(0, 1, 0))
  await digSafe(bot, f)
  await digSafe(bot, f.offset(0, -1, 0))
  await ensureFloor(bot, f.offset(0, -2, 0))
  await goToBlock(bot, f.offset(0, -1, 0), 15000)
}

// 水平に1マス進む
async function tunnelStep (bot, dir) {
  const cur = bot.entity.position.floored()
  const f = cur.plus(dir)
  await digSafe(bot, f.offset(0, 1, 0))
  await digSafe(bot, f)
  await ensureFloor(bot, f.offset(0, -1, 0))
  await goToBlock(bot, f, 15000)
}

/**
 * 目標の高さ targetY まで階段を掘って下りる。
 * 前回の階段の一番下を覚えていれば、まずそこまで歩いて行く。
 */
async function descend (bot, agent, targetY) {
  const mem = agent.memory.get('mine')
  let dirIndex = mem?.dir ?? 0

  if (mem) {
    const bottom = new Vec3(mem.x, mem.y, mem.z)
    try {
      agent.log(`前回の採掘場所 (${bottom.x}, ${bottom.y}, ${bottom.z}) に向かいます`)
      await goToBlock(bot, bottom, 5 * 60 * 1000)
      if (bottom.y <= targetY) return
    } catch (e) {
      if (agent.combat.active) throw e
      agent.log('前回の採掘場所に行けないので、ここから掘ります', false)
    }
  }

  if (bot.entity.position.y <= targetY) return
  agent.log(`高さ ${targetY} まで階段を掘って下ります`)
  let blocked = 0
  while (bot.entity.position.floored().y > targetY) {
    try {
      await stairStep(bot, DIRS[dirIndex])
      await keepLit(bot)
      blocked = 0
      const p = bot.entity.position.floored()
      agent.memory.set('mine', { x: p.x, y: p.y, z: p.z, dir: dirIndex })
    } catch (e) {
      if (agent.combat.active) throw e
      blocked++
      agent.log(`階段: ${e.message} → 向きを変えます`, false)
      dirIndex = (dirIndex + 1) % 4
      if (blocked >= 4) throw new Error('これ以上下に掘り進めません')
    }
  }
}

/**
 * 地下を探索するためにトンネルを length マス掘る（鉱石が見えたら呼び出し元が採掘する）。
 * 溶岩・水に当たったら別の方向へ。
 */
function makeTunnelExplorer (bot, agent, length = 16) {
  let dirIndex = Math.floor(Math.random() * 4)
  return async () => {
    // 毎回少しずつ向きを変えて、同じ場所を掘らない
    dirIndex = (dirIndex + (Math.random() < 0.5 ? 1 : 3)) % 4
    let blocked = 0
    for (let i = 0; i < length; i++) {
      try {
        await tunnelStep(bot, DIRS[dirIndex])
        await keepLit(bot)
      } catch (e) {
        if (agent.combat.active) throw e
        agent.log(`トンネル: ${e.message} → 向きを変えます`, false)
        dirIndex = (dirIndex + 1) % 4
        if (++blocked >= 4) return
      }
    }
  }
}

/**
 * 地下の鉱石を集める。
 *  1. まず今いる場所の近く（半径24）を探す
 *  2. なければ targetY まで階段で下りる
 *  3. 半径32を探し、なければトンネルを掘って探索、を繰り返す
 */
async function mineDeep (bot, agent, { ores, item, target, y, label, shouldStop }) {
  try {
    const done = await collectUntil(bot, ores, item, target,
      { maxDistance: 24, exploreTries: 0, label, shouldStop })
    if (done) return true
  } catch (e) {
    if (agent.combat.active) throw e
    // 近くになかった → 下りる
  }
  await descend(bot, agent, y)
  await keepLit(bot)
  return collectUntil(bot, ores, item, target, {
    afterEach: () => keepLit(bot), // 鉱石を掘るたびに周りの明るさを確認
    maxDistance: 32,
    exploreTries: 10,
    label,
    batch: 4,
    shouldStop,
    explorer: makeTunnelExplorer(bot, agent)
  })
}

module.exports = { mineDeep, descend, makeTunnelExplorer, MineDanger }
