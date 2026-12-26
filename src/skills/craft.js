// クラフト系スキル
const { count, findItem, isLog, isPlanks, has, sleep, withTimeout } = require('../util')
const { gatherLogs, collectDrop } = require('./gather')
const { placeNearby, digAt, reach } = require('./build')
const { goNear } = require('./movement')

// 板材を n 枚以上にする（足りなければ原木から作り、原木もなければ伐採）
async function ensurePlanks (bot, n) {
  while (count(bot, isPlanks) < n) {
    const need = n - count(bot, isPlanks)
    let log = findItem(bot, isLog)
    if (!log && bot.agent?.base?.chestCount(isLog) > 0) {
      await bot.agent.base.withdraw(isLog, Math.ceil(need / 4) + 2, '板材の材料')
      log = findItem(bot, isLog)
    }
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
    } catch (_) {}
    // 近づけなかった（壁の向こう、など）→ その作業台は使わない
    if (reach(bot, table.position) > 4.3) table = null
  }
  if (table) table = bot.blockAt(table.position) // 最新の状態で取り直す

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

  // 本当に作業台か、手が届くかを確認してから使う
  if (!table || table.name !== 'crafting_table') throw new Error('作業台を用意できませんでした')
  if (reach(bot, table.position) > 4.3) throw new Error('作業台に手が届きません')

  try {
    return await fn(table)
  } finally {
    if (placedPos) {
      // 置いた作業台を壊して、落ちた作業台を拾うまで回収する
      try {
        await digAt(bot, placedPos)
        const ok = await collectDrop(bot, 'crafting_table', placedPos)
        if (!ok) bot.agent?.log('作業台を拾えませんでした（次に必要なときにまた作ります）', false)
      } catch (e) {
        bot.agent?.log(`作業台の回収に失敗: ${e.message}`, false)
      }
    }
  }
}

// レシピが 3x3（作業台が必要）か。requiresTable がなければ形の大きさで判定する
function needsTable (recipe) {
  if (typeof recipe.requiresTable === 'boolean') return recipe.requiresTable
  const shape = recipe.inShape
  if (shape) return shape.length > 2 || shape.some(row => row.length > 2)
  return (recipe.ingredients?.length || 0) > 4
}

/**
 * アイテムを qty 個クラフトする。
 * 手持ち（2x2）で作れるレシピがあればそのまま作り、作業台が必要なもの（ツルハシ・剣・かまど・
 * チェスト・ベッドなど）は、必ず作業台のところへ行ってから作る。
 */
async function craftItem (bot, name, qty = 1) {
  const item = bot.registry.itemsByName[name]
  if (!item) throw new Error(`不明なアイテム: ${name}`)
  const before = count(bot, name)

  const small = bot.recipesFor(item.id, null, 1, null).filter(r => !needsTable(r))
  if (small.length) {
    await bot.craft(small[0], Math.ceil(qty / small[0].result.count), null)
  } else {
    await withCraftingTable(bot, async (table) => {
      const recipes = bot.recipesFor(item.id, null, 1, table)
      if (!recipes.length) throw new Error(`素材不足で ${name} を作れません`)
      bot.agent?.log(`作業台で ${name} を作ります`, false)
      await bot.craft(recipes[0], Math.ceil(qty / recipes[0].result.count), table)
    })
  }
  if (count(bot, name) <= before) throw new Error(`${name} のクラフトに失敗しました`)
  bot.agent?.log(`${name} をクラフトしました (${before} → ${count(bot, name)})`)
}

/**
 * かまどで inputName を n 個焼く。燃料は石炭（8個焼ける）、なければ板材（1.5個焼ける）。
 * 焼けた数を返す。
 */
async function smelt (bot, furnaceBlock, inputName, n) {
  const reg = bot.registry
  n = Math.min(n, count(bot, inputName))
  if (n <= 0) return 0

  let fuel = null
  let fuelCount = 0
  const coal = findItem(bot, x => x === 'coal' || x === 'charcoal')
  if (coal && count(bot, coal.name) >= Math.ceil(n / 8)) {
    fuel = coal.name
    fuelCount = Math.ceil(n / 8)
  } else {
    await ensurePlanks(bot, Math.ceil(n / 1.5))
    fuel = findItem(bot, isPlanks).name
    fuelCount = Math.min(count(bot, fuel), Math.ceil(n / 1.5))
    n = Math.min(n, count(bot, inputName)) // 原木を焼く場合、板材づくりで減っていることがある
    if (n <= 0) return 0
  }

  const furnace = await withTimeout(bot.openFurnace(furnaceBlock), 15000, 'かまどを開く')
  bot.agent?.holdStill(n * 10500 + 20000) // 焼き上がるまで動かなくても正常
  let got = 0
  try {
    if (furnace.outputItem()) await furnace.takeOutput() // 前回の焼き残し
    const oldInput = furnace.inputItem()
    if (oldInput && oldInput.name !== inputName) await furnace.takeInput()
    const oldFuel = furnace.fuelItem()
    if (!oldFuel || oldFuel.name === fuel) await furnace.putFuel(reg.itemsByName[fuel].id, null, fuelCount)
    await furnace.putInput(reg.itemsByName[inputName].id, null, n)
    bot.agent?.log(`かまどで ${inputName} を ${n} 個焼きます（燃料: ${fuel}）`)

    const deadline = Date.now() + n * 10500 + 15000 // 1個10秒
    while (got < n && Date.now() < deadline) {
      await sleep(1000)
      const out = furnace.outputItem()
      if (out && out.count > 0) {
        got += out.count
        await furnace.takeOutput()
      }
    }
  } finally {
    furnace.close()
  }
  return got
}

module.exports = { ensurePlanks, ensureSticks, withCraftingTable, craftItem, smelt }
