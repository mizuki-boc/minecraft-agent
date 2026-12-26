// 移動系スキル
const { goals } = require('mineflayer-pathfinder')
const { withTimeout } = require('../util')

const { GoalNear, GoalBlock, GoalXZ } = goals

async function runGoal (bot, goal, label, timeoutMs = 90000) {
  // 戦闘中は移動指示を出さない（pvp の追跡ゴールを上書きしてしまうため）
  if (bot.agent) await bot.agent.waitUntilSafe()
  await withTimeout(
    bot.pathfinder.goto(goal),
    timeoutMs,
    label,
    () => bot.pathfinder.setGoal(null)
  )
}

// pos の range ブロック以内まで移動
async function goNear (bot, pos, range = 2, timeoutMs) {
  if (bot.entity.position.distanceTo(pos.offset(0.5, 0, 0.5)) <= range + 0.5) return
  await runGoal(bot, new GoalNear(pos.x, pos.y, pos.z, range), `移動 ${fmt(pos)}`, timeoutMs)
}

// ちょうどそのブロックの上に立つ
async function goToBlock (bot, pos, timeoutMs) {
  const p = bot.entity.position
  if (Math.floor(p.x) === pos.x && Math.floor(p.y) === pos.y && Math.floor(p.z) === pos.z) return
  await runGoal(bot, new GoalBlock(pos.x, pos.y, pos.z), `移動 ${fmt(pos)}`, timeoutMs)
}

// 資源が見つからないときにランダムな方向へ探索する
async function explore (bot, distance = 48) {
  const angle = Math.random() * Math.PI * 2
  const p = bot.entity.position
  const x = Math.floor(p.x + Math.cos(angle) * distance)
  const z = Math.floor(p.z + Math.sin(angle) * distance)
  bot.agent?.log(`周囲を探索します (${x}, ${z})`)
  try {
    await runGoal(bot, new GoalXZ(x, z), '探索', 60000)
  } catch (e) {
    // 探索は途中までで十分
  }
}

const fmt = (p) => `(${p.x}, ${p.y}, ${p.z})`

module.exports = { goNear, goToBlock, explore, fmt }
