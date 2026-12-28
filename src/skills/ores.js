// 価値の高い鉱石の「ついで掘り」
//
// 探索・採集・トンネル掘りの途中で、鉄やダイヤなどの鉱石が見えたら、
// 掘れるツルハシを持っている場合に限り、本来の作業を中断して掘る。
// 同じ鉱脈（隣り合った同じ鉱石）はまとめて掘る。集めた物は拠点に戻ったときにチェストへしまう。
const { hasTool, withTimeout, sleep } = require('../util')
const { isWet } = require('./water')
const { lineOfSight, exposedLight } = require('./vision')
const { lavaNear } = require('./hazards')

// value: 優先度（高いほど先に掘る） / tier: 必要なツルハシ
const ORES = [
  { name: 'ダイヤモンド', blocks: ['diamond_ore', 'deepslate_diamond_ore'], tier: 'iron', value: 10 },
  { name: 'エメラルド', blocks: ['emerald_ore', 'deepslate_emerald_ore'], tier: 'iron', value: 9 },
  { name: '金鉱石', blocks: ['gold_ore', 'deepslate_gold_ore'], tier: 'iron', value: 6 },
  { name: '鉄鉱石', blocks: ['iron_ore', 'deepslate_iron_ore'], tier: 'stone', value: 7 },
  { name: 'レッドストーン', blocks: ['redstone_ore', 'deepslate_redstone_ore'], tier: 'iron', value: 4 },
  { name: 'ラピスラズリ', blocks: ['lapis_ore', 'deepslate_lapis_ore'], tier: 'stone', value: 4 },
  { name: '銅鉱石', blocks: ['copper_ore', 'deepslate_copper_ore'], tier: 'stone', value: 2 },
  { name: '石炭', blocks: ['coal_ore', 'deepslate_coal_ore'], tier: 'wooden', value: 3 }
]

const MAX_BLOCKS_PER_DETOUR = 24
const DETOUR_TIMEOUT = 90 * 1000
const THROTTLE = 4000

// 今のツルハシで掘れる鉱石の { id → 情報 } を作る（onlyIds があればその鉱石だけ）
function mineableOres (bot, excludeIds = [], onlyIds = null) {
  const map = new Map()
  for (const ore of ORES) {
    if (!hasTool(bot, 'pickaxe', ore.tier)) continue
    for (const b of ore.blocks) {
      const id = bot.registry.blocksByName[b]?.id
      if (id === undefined || excludeIds.includes(id)) continue
      if (onlyIds && !onlyIds.includes(id)) continue
      map.set(id, ore)
    }
  }
  return map
}

function allowed (bot, p) {
  return !bot.agent?.base?.isNearBase(p) && !bot.agent?.isDangerZone(p) && !isWet(bot, p) && !lavaNear(bot, p, 2)
}

// 見えているか（空気に触れていて、視線が通り、暗すぎない。すぐ近くなら暗くてもよい）
function seen (bot, p) {
  const { exposed, light } = exposedLight(bot, p)
  if (!exposed) return false
  const dist = bot.entity.position.distanceTo(p)
  if (light !== null && light <= 0 && dist > 6) return false
  const block = bot.blockAt(p)
  return !!block && lineOfSight(bot, block)
}

let lastRun = 0

/**
 * 近くに見えている価値の高い鉱石を掘る。掘った個数を返す。
 * @param radius     探す範囲
 * @param excludeIds 本来の作業で集めているブロック（二重に掘らない）
 */
async function grabValuables (bot, {
  radius = 16, excludeIds = [], onlyIds = null, force = false,
  nearUnseen = 0, // この距離以内なら、見えていなくても掘る（掘っている鉱脈の続き）
  quiet = false
} = {}) {
  const agent = bot.agent
  if (!force && Date.now() - lastRun < THROTTLE) return 0
  lastRun = Date.now()
  if (agent && (agent.combat.active || agent.breath?.active || agent.heat?.active || agent.paused)) return 0

  const ores = mineableOres(bot, excludeIds, onlyIds)
  if (!ores.size) return 0
  const me0 = bot.entity.position
  const found = bot.findBlocks({ matching: [...ores.keys()], maxDistance: radius, count: 64 })
    .filter(p => allowed(bot, p) && (p.distanceTo(me0) <= nearUnseen || seen(bot, p)))
  if (!found.length) return 0

  const me = bot.entity.position
  found.sort((a, b) => {
    const va = ores.get(bot.blockAt(a).type).value
    const vb = ores.get(bot.blockAt(b).type).value
    return vb - va || a.distanceTo(me) - b.distanceTo(me)
  })
  const first = ores.get(bot.blockAt(found[0]).type)
  if (!quiet) agent?.log(`${first.name}を見つけたので、ついでに掘ります`)

  // 最初の鉱石から始めて、同じ鉱脈（隣り合った鉱石）をたどる
  const queue = [found[0]]
  const done = new Set()
  const key = (p) => `${p.x},${p.y},${p.z}`
  const started = Date.now()
  let mined = 0
  while (queue.length && mined < MAX_BLOCKS_PER_DETOUR && Date.now() - started < DETOUR_TIMEOUT) {
    const p = queue.shift()
    if (done.has(key(p))) continue
    done.add(key(p))
    const block = bot.blockAt(p)
    if (!block || !ores.has(block.type) || !allowed(bot, p)) continue
    if (agent) await agent.waitUntilSafe()
    try {
      await withTimeout(bot.collectBlock.collect(block, { ignoreNoPath: true }), 30000, '鉱石',
        () => { bot.pathfinder.setGoal(null); bot.collectBlock.cancelTask?.() })
      mined++
    } catch (e) {
      if (agent?.combat.active) break
      continue
    }
    // 隣り合った同じ種類の鉱石を追加（鉱脈）
    const vein = bot.findBlocks({ matching: [block.type], maxDistance: 3, count: 16, point: p })
      .filter(v => !done.has(key(v)))
    queue.push(...vein)
    await sleep(100)
  }
  if (mined && !quiet) {
    agent?.log(`${first.name}などを ${mined} 個掘りました（拠点に戻ったらチェストにしまいます）`)
    agent?.memory.journal('ore', `ついで掘り: ${first.name}など ${mined}個`, bot.entity.position)
  }
  return mined
}

/**
 * 必要な数がそろったあとで、近くに残っている同じ鉱石を取り残しなく回収する。
 * 見えている物（半径16）と、見えていなくても すぐ近く（半径6：掘っていた鉱脈の続き）の物。
 */
async function sweepRemaining (bot, ids, label) {
  let total = 0
  for (let round = 0; round < 6; round++) {
    const n = await grabValuables(bot, { onlyIds: ids, radius: 16, nearUnseen: 6, force: true, quiet: true })
    total += n
    if (n === 0) break
  }
  if (total) {
    bot.agent?.log(`近くに残っていた${label}も ${total} 個回収しました（余りはチェストにしまいます）`)
    bot.agent?.memory.journal('ore', `取り残しの回収: ${label} ${total}個`, bot.entity.position)
  }
  return total
}

module.exports = { grabValuables, sweepRemaining, ORES }
