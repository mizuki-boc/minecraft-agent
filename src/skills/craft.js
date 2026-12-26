// クラフト系スキル
const { count, findItem, isLog, isPlanks, has } = require('../util')
const { gatherLogs, pickupItems } = require('./gather')
const { placeNearby, digAt, reach } = require('./build')
const { goNear } = require('./movement')

// 板材を n 枚以上にする（足りなければ原木から作り、原木もなければ伐採）
async function ensurePlanks (bot, n) {
  while (count(bot, isPlanks) < n) {
    const need = n - count(bot, isPlanks)
    let log = findItem(bot, isLog)
    if (!log) {
      await gatherLogs(bot, Math.ceil(need / 4))
      log = findItem(bot, isLog)
      if (!log) throw new Error('原木がありません')
    }
    const plankName = log.name.replace(/_log$/, '_planks')
    const plank = bot.registry.itemsByName[plankName]
    if (!plank) throw new Error(`${log.name} から板材を作れません`)
    const recipe = bot.recipesFor(plank.id, null, 1, null)[0]
    if (!recipe) throw new Error('板材のレシピが見つかりません')
    const times = Math.min(log.count, Math.ceil(need / recipe.result.count))
    await bot.craft(recipe, times, null)
  }
}

async function ensureSticks (bot, n) {
  while (count(bot, 'stick') < n) {
    const need = n - count(bot, 'stick')
    await ensurePlanks(bot, 2 * Math.ceil(need / 4)) // 板材2枚 → 棒4本
    await craftItem(bot, 'stick', need)
  }
}

/**
 * 作業台を使う処理を実行する。
 * 近く（手の届く範囲）に作業台がなければ持っている作業台を置き、終わったら回収する。
 */
async function withCraftingTable (bot, fn) {
  const tableId = bot.registry.blocksByName.crafting_table.id
  let table = bot.findBlock({ matching: tableId, maxDistance: 16 })
  if (table && reach(bot, table.position) > 4.3) {
    try {
      await goNear(bot, table.position, 2, 20000)
    } catch (_) {
      table = null
    }
  }

  let placedPos = null
  if (!table) {
    if (!has(bot, 'crafting_table')) {
      await ensurePlanks(bot, 4)
      const r = bot.recipesFor(bot.registry.itemsByName.crafting_table.id, null, 1, null)[0]
      if (!r) throw new Error('作業台を作れません')
      await bot.craft(r, 1, null)
    }
    placedPos = await placeNearby(bot, 'crafting_table')
    table = bot.blockAt(placedPos)
  }

  try {
    return await fn(table)
  } finally {
    if (placedPos) {
      try {
        await digAt(bot, placedPos)
        await pickupItems(bot, 4)
      } catch (_) {}
    }
  }
}

// アイテムを qty 個クラフトする（2x2 で作れなければ作業台を使う）
async function craftItem (bot, name, qty = 1) {
  const item = bot.registry.itemsByName[name]
  if (!item) throw new Error(`不明なアイテム: ${name}`)
  const before = count(bot, name)

  const inv = bot.recipesFor(item.id, null, 1, null)
  if (inv.length) {
    await bot.craft(inv[0], Math.ceil(qty / inv[0].result.count), null)
  } else {
    await withCraftingTable(bot, async (table) => {
      const recipes = bot.recipesFor(item.id, null, 1, table)
      if (!recipes.length) throw new Error(`素材不足で ${name} を作れません`)
      await bot.craft(recipes[0], Math.ceil(qty / recipes[0].result.count), table)
    })
  }
  bot.agent?.log(`${name} をクラフトしました (${before} → ${count(bot, name)})`)
}

module.exports = { ensurePlanks, ensureSticks, withCraftingTable, craftItem }
