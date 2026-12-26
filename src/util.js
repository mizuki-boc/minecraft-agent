// 汎用ヘルパー
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// promise に制限時間をつける。時間切れなら onTimeout を呼んでから例外を投げる。
async function withTimeout (promise, ms, label = 'task', onTimeout = () => {}) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout() } catch (_) {}
      reject(new Error(`タイムアウト: ${label} (${ms / 1000}s)`))
    }, ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

// ---- インベントリ ----
function count (bot, nameOrFn) {
  const match = typeof nameOrFn === 'function' ? nameOrFn : (n) => n === nameOrFn
  return bot.inventory.items()
    .filter(i => match(i.name))
    .reduce((sum, i) => sum + i.count, 0)
}

function has (bot, nameOrFn, n = 1) {
  return count(bot, nameOrFn) >= n
}

function findItem (bot, nameOrFn) {
  const match = typeof nameOrFn === 'function' ? nameOrFn : (n) => n === nameOrFn
  return bot.inventory.items().find(i => match(i.name))
}

const isLog = (n) => n.endsWith('_log') && !n.startsWith('stripped_')
const isPlanks = (n) => n.endsWith('_planks')
const BUILD_BLOCKS = ['cobblestone', 'cobbled_deepslate']
const isBuildBlock = (n) => BUILD_BLOCKS.includes(n)

const TIERS = ['wooden', 'stone', 'iron', 'golden', 'diamond', 'netherite']
// 指定ランク以上の道具を持っているか（例: hasTool(bot, 'pickaxe', 'stone')）
function hasTool (bot, kind, minTier = 'wooden') {
  const min = TIERS.indexOf(minTier)
  return bot.inventory.items().some(i => {
    const [tier, k] = i.name.split('_')
    return k === kind && TIERS.indexOf(tier) >= min && TIERS.indexOf(tier) !== -1
  })
}

function freeSlots (bot) {
  return bot.inventory.emptySlotCount()
}

module.exports = {
  sleep, withTimeout, count, has, findItem, isLog, isPlanks,
  BUILD_BLOCKS, isBuildBlock, hasTool, freeSlots, TIERS
}
