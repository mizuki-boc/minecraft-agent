// 生存系スキル：食事・昼夜判定・睡眠
const { sleep } = require('../util')

// minecraft-data に食べ物一覧がない場合の予備
const FALLBACK_FOOD = {
  cooked_beef: 8, cooked_porkchop: 8, cooked_mutton: 6, cooked_chicken: 6, bread: 5,
  baked_potato: 5, apple: 4, carrot: 3, beef: 3, porkchop: 3, mutton: 2, chicken: 2, sweet_berries: 2
}
const BAD_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'suspicious_stew', 'chorus_fruit'])

async function eatIfHungry (bot, threshold) {
  if (bot.food >= threshold) return false
  const foods = bot.registry.foodsByName
  const points = (name) => foods ? foods[name]?.foodPoints : FALLBACK_FOOD[name]
  const candidates = bot.inventory.items()
    .filter(i => points(i.name) && !BAD_FOOD.has(i.name))
    .sort((a, b) => points(b.name) - points(a.name))
  if (!candidates.length) return false
  try {
    await bot.equip(candidates[0], 'hand')
    await bot.consume()
    bot.agent?.log(`${candidates[0].name} を食べました（空腹度 ${bot.food}）`, false)
    return true
  } catch (e) {
    return false
  }
}

// ベッドで寝られる時間帯か（夜 or 雷雨）
function isNight (bot) {
  const t = bot.time.timeOfDay
  return (t >= 12542 && t <= 23459) || bot.thunderState > 0
}

/**
 * ベッドで眠り、朝まで待つ。
 * 戻り値: 'slept' | 'monsters' | 'day' | 'far' | 'error'
 */
async function sleepInBed (bot, bedBlock) {
  // ベッドまで遠すぎると眠れない（サーバーは約3ブロック以内を求める）
  if (bedBlock) {
    const b = bedBlock.position.offset(0.5, 0.5, 0.5)
    const p = bot.entity.position
    if (Math.abs(p.x - b.x) > 2.5 || Math.abs(p.z - b.z) > 2.5 || Math.abs(p.y - b.y) > 2) return 'far'
  }
  try {
    await bot.sleep(bedBlock)
  } catch (e) {
    const msg = e.message || ''
    if (/monster/i.test(msg)) return 'monsters'
    if (/far|too far|遠/i.test(msg)) return 'far'
    if (/night|day|thunder/i.test(msg)) return 'day'
    bot.agent?.log(`眠れませんでした: ${msg}`, false)
    return 'error'
  }
  bot.agent?.log('おやすみなさい…')
  // 起きるまで待つ（ほかのプレイヤーが起きていると朝にならないので上限つき）
  await Promise.race([
    new Promise(resolve => bot.once('wake', resolve)),
    sleep(8 * 60 * 1000)
  ])
  if (bot.isSleeping) {
    try { await bot.wake() } catch (_) {}
  }
  return 'slept'
}

module.exports = { eatIfHungry, isNight, sleepInBed }
