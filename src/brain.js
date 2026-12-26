// 行動計画：上から順に「まだ終わっていない最初のステップ」を実行する。
// done() は毎回評価し直すので、道具を失っても自動でやり直す。
const { count, has, hasTool, findItem, isLog, isPlanks, isBuildBlock } = require('./util')
const { gatherLogs, mineCobblestone, mineCoal, mineIron, huntWool } = require('./skills/gather')
const { ensurePlanks, ensureSticks, craftItem } = require('./skills/craft')

// 作業台をまだ持っていなければ、その分の板材(4枚)も見込む
const tableExtra = (bot) => (has(bot, 'crafting_table') ? 0 : 4)

function buildPlan (agent) {
  const { bot, base } = agent

  return [
    {
      name: '原木を集める',
      done: () => hasTool(bot, 'pickaxe') || count(bot, isLog) + count(bot, isPlanks) / 4 >= 6,
      run: () => gatherLogs(bot, 6)
    },
    {
      name: '木のツルハシを作る',
      done: () => hasTool(bot, 'pickaxe'),
      run: async () => {
        await ensureSticks(bot, 2)
        await ensurePlanks(bot, 3 + tableExtra(bot))
        await craftItem(bot, 'wooden_pickaxe')
      }
    },
    {
      // 丸石は木のツルハシ以上がないと回収できない
      name: '丸石を掘って石の道具を作る',
      done: () => hasTool(bot, 'pickaxe', 'stone') && hasTool(bot, 'sword', 'stone'),
      run: async () => {
        await mineCobblestone(bot, 5)
        await ensureSticks(bot, 3)
        if (!hasTool(bot, 'pickaxe', 'stone')) await craftItem(bot, 'stone_pickaxe')
        if (!hasTool(bot, 'sword', 'stone')) await craftItem(bot, 'stone_sword')
      }
    },
    {
      name: '丸石の拠点を建てる',
      done: () => base.built,
      run: () => base.build()
    },
    {
      name: 'チェストを作って拠点に置く',
      done: () => base.hasChest(),
      run: async () => {
        if (!has(bot, 'chest')) {
          await ensurePlanks(bot, 8 + tableExtra(bot))
          await craftItem(bot, 'chest')
        }
        await base.placeChest()
      }
    },
    {
      name: 'ベッドを作って拠点に置く',
      done: () => base.hasBed(),
      run: async () => {
        if (!findItem(bot, n => n.endsWith('_bed'))) {
          await base.leave()
          const color = await huntWool(bot, 3)
          await ensurePlanks(bot, 3 + tableExtra(bot))
          await craftItem(bot, `${color}_bed`)
        }
        await base.placeBed()
      }
    },
    {
      // 暗い室内には敵がわくので、石炭が手に入ればたいまつを置く
      name: 'たいまつで拠点を照らす',
      done: () => base.hasTorch() || agent.cooldownActive('torch'),
      run: async () => {
        if (!has(bot, 'torch')) {
          if (!has(bot, 'coal') && !has(bot, 'charcoal')) {
            try {
              await base.leave()
              await mineCoal(bot, 1)
            } catch (e) {
              agent.log('石炭が見つからないので、たいまつは後回しにします')
              agent.setCooldown('torch', 10 * 60 * 1000)
              return
            }
          }
          await ensureSticks(bot, 1)
          await craftItem(bot, 'torch', 4)
        }
        await base.placeTorch()
      }
    }
  ]
}

// 計画がすべて終わった後の日課：資源を集めてはチェストにしまう
function buildRoutine (agent) {
  const { bot, base } = agent
  const isBuild = (n) => isBuildBlock(n)
  const jobs = [
    { name: '丸石を集める', run: () => mineCobblestone(bot, count(bot, isBuild) + 32) },
    { name: '石炭を探す', run: () => mineCoal(bot, count(bot, 'coal') + 4) },
    // 鉄鉱石は石のツルハシ以上が必要
    { name: '鉄鉱石を探す', run: () => mineIron(bot, count(bot, 'raw_iron') + 3) },
    { name: '原木を集める', run: () => gatherLogs(bot, count(bot, isLog) + 8) }
  ]
  let i = 0
  return {
    name: '日課（資源集め → チェストに格納）',
    run: async () => {
      const job = jobs[i++ % jobs.length]
      agent.log(`日課: ${job.name}`)
      await base.leave()
      try {
        await job.run()
      } catch (e) {
        agent.log(`${job.name}: ${e.message}`, false)
      }
      await base.deposit()
    }
  }
}

module.exports = { buildPlan, buildRoutine }
