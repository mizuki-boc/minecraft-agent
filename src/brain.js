// 行動計画：上から順に「まだ終わっていない最初のステップ」を実行する。
// done() は毎回評価し直すので、道具を失ったり壊れたりしても自動でやり直す。
//
// 最終目標はダイヤモンドの収集。そのために
//   木の道具 → 石の道具 → 拠点 → かまど → 鉄の道具 → ダイヤ採掘 → ダイヤの道具
// の順に準備を進める。
const { count, has, hasTool, findItem, isLog, isPlanks, isBuildBlock, isFood, freeSlots, sleep, RAW_MEAT } = require('./util')
const { gatherLogs, mineCobblestone, mineCoal, huntWool, huntFood, pickupItems } = require('./skills/gather')
const { goNear } = require('./skills/movement')
const { Vec3 } = require('vec3')
const { ensurePlanks, ensureSticks, craftItem } = require('./skills/craft')
const { mineDeep } = require('./skills/mining')

// 作業台をまだ持っていなければ、その分の板材(4枚)も見込む
const tableExtra = (bot) => (has(bot, 'crafting_table') ? 0 : 4)
const isBuild = (n) => isBuildBlock(n)

const IRON_ORES = ['iron_ore', 'deepslate_iron_ore']
const DIAMOND_ORES = ['diamond_ore', 'deepslate_diamond_ore']

/**
 * たいまつを n 本以上にする。材料は 石炭（なければ探す）→ 木炭（原木をかまどで焼く）の順。
 * たいまつ4本 = 石炭(木炭)1個 + 棒1本
 */
async function ensureTorches (agent, n) {
  const { bot, base } = agent
  if (count(bot, 'torch') >= n) return
  // チェストにしまってある たいまつ・石炭 を先に使う
  await base.withdraw('torch', n - count(bot, 'torch'), 'たいまつ')
  if (count(bot, 'torch') >= n) return
  const need = Math.ceil((n - count(bot, 'torch')) / 4)
  const fuel = () => count(bot, 'coal') + count(bot, 'charcoal')
  if (fuel() < need) await base.withdraw(x => x === 'coal' || x === 'charcoal', need - fuel(), 'たいまつの材料')

  if (fuel() < need) {
    try {
      await base.leave()
      await mineCoal(bot, count(bot, 'coal') + (need - fuel()))
    } catch (e) {
      if (agent.combat.active) throw e
      agent.log('石炭が見つからないので、原木を焼いて木炭を作ります', false)
    }
  }
  if (fuel() < need && base.hasFurnace()) {
    const logs = need - fuel()
    // 燃料の板材にも原木を使うので多めに
    if (count(bot, isLog) < logs * 2 + 2) {
      await base.leave()
      await gatherLogs(bot, logs * 2 + 2)
    }
    const log = findItem(bot, isLog)
    await base.smelt(log.name, Math.min(log.count, logs))
  }
  const k = Math.min(need, fuel())
  if (k <= 0) throw new Error('たいまつの材料（石炭・木炭）がありません')
  await ensureSticks(bot, k)
  await craftItem(bot, 'torch', k * 4)
}

function buildPlan (agent) {
  const { bot, base, config } = agent

  return [
    {
      // やられた直後なら、落とした持ち物を拾いに行く（アイテムは5分で消える）
      name: 'やられた場所に落とした持ち物を拾いに行く',
      done: () => {
        const d = agent.memory.get('lastDeath')
        // 溺死・溶岩の場合は拾いに行かない（同じ死に方を繰り返すため）
        return !d || d.recovered || d.cause === 'drown' || d.cause === 'lava' ||
          agent.isDangerZone(d.pos) || Date.now() - d.t > 4 * 60 * 1000 ||
          new Vec3(d.pos.x, d.pos.y, d.pos.z).distanceTo(bot.entity.position) > 200
      },
      run: async () => {
        const d = agent.memory.get('lastDeath')
        agent.memory.set('lastDeath', { ...d, recovered: true }) // 挑戦は1回だけ
        if (base.isInside()) await base.leave()
        await goNear(bot, new Vec3(d.pos.x, d.pos.y, d.pos.z), 2, 90000)
        await pickupItems(bot, 8)
        agent.log('落とした持ち物を拾いました')
      }
    },
    {
      // 以前のバージョンの狭い拠点（5x5）があれば、チェストの中身を運び出して引っ越す
      name: '旧拠点から荷物を運び出す',
      done: () => !base.legacy,
      run: () => base.evacuateLegacy()
    },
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
      // 再起動したときや、クリーパーに壊されたときに拠点を直す
      name: '拠点の壊れた所を修理する',
      done: () => !base.missingBlocks(),
      run: () => base.repair()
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
      // 作業台を拠点に置いておけば、毎回置いて回収する手間がなくなる
      name: '作業台を拠点に置く',
      done: () => base.hasTable(),
      run: async () => {
        if (!has(bot, 'crafting_table')) {
          await ensurePlanks(bot, 4)
          await craftItem(bot, 'crafting_table')
        }
        await base.placeTable()
      }
    },
    {
      // 毎回丸石の栓を掘って塞ぐのは時間がかかるので、ドアにする（壊されたら付け直す）
      name: '拠点にドアを付ける',
      done: () => base.hasDoor(),
      run: async () => {
        if (!findItem(bot, n => n.endsWith('_door') && !n.includes('trapdoor') && n !== 'iron_door')) {
          // ドアは同じ種類の板材6枚から3枚できる（作業台が必要）
          await ensurePlanks(bot, 6 + tableExtra(bot))
          const plank = bot.inventory.items().filter(i => isPlanks(i.name)).sort((a, b) => b.count - a.count)[0]
          await craftItem(bot, plank.name.replace(/_planks$/, '_door'))
        }
        await base.installDoor()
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
      // 鉄鉱石を焼いて鉄インゴットにするために必要
      name: 'かまどを作って拠点に置く',
      done: () => base.hasFurnace(),
      run: async () => {
        if (!has(bot, 'furnace')) {
          if (count(bot, isBuild) < 8 + 4) {
            await base.leave()
            await mineCobblestone(bot, 8 + 4)
          }
          await craftItem(bot, 'furnace')
        }
        await base.placeFurnace()
      }
    },
    {
      // 暗い室内には敵がわくので、たいまつで照らす
      name: 'たいまつで拠点を照らす',
      done: () => base.hasTorch(),
      run: async () => {
        await ensureTorches(agent, 4)
        await base.placeTorch()
      }
    },
    {
      // 地下は暗く、敵がわき続ける。たいまつを持って行き、7ブロックおきに置く
      name: '地下用のたいまつを用意する',
      done: () => count(bot, 'torch') >= 8,
      run: () => ensureTorches(agent, 16)
    },
    {
      // 鉄鉱石は石のツルハシ以上、ダイヤモンドは鉄のツルハシ以上でないと回収できない
      name: '鉄を掘って鉄のツルハシと鉄の剣を作る',
      done: () => hasTool(bot, 'pickaxe', 'iron') && hasTool(bot, 'sword', 'iron'),
      run: async () => {
        const needPick = !hasTool(bot, 'pickaxe', 'iron')
        const needSword = !hasTool(bot, 'sword', 'iron')
        const ingotsNeeded = (needPick ? 3 : 0) + (needSword ? 2 : 0)
        // ついで掘りでチェストにしまってある鉄を先に使う
        await base.withdraw('iron_ingot', ingotsNeeded - count(bot, 'iron_ingot'), '鉄の道具')
        await base.withdraw('raw_iron', ingotsNeeded - count(bot, 'iron_ingot') - count(bot, 'raw_iron'), '鉄の道具')
        const rawNeeded = ingotsNeeded - count(bot, 'iron_ingot')

        if (rawNeeded > 0 && count(bot, 'raw_iron') < rawNeeded) {
          await base.leave()
          agent.log(`鉄鉱石を ${rawNeeded} 個探しに行きます`)
          await mineDeep(bot, agent, {
            ores: IRON_ORES, item: 'raw_iron', target: rawNeeded, y: config.ironY, label: '鉄鉱石'
          })
        }
        if (count(bot, 'iron_ingot') < ingotsNeeded) {
          await base.smelt('raw_iron', ingotsNeeded - count(bot, 'iron_ingot'))
        }
        await ensureSticks(bot, (needPick ? 2 : 0) + (needSword ? 1 : 0))
        if (needPick) await craftItem(bot, 'iron_pickaxe')
        if (needSword) await craftItem(bot, 'iron_sword')
      }
    }
  ]
}

// ---- 最終目標：ダイヤモンド採掘の遠征 ----
function buildRoutine (agent) {
  const { bot, base, config } = agent

  // 遠征前の準備：食料・建材・原木
  async function prepare () {
    if (count(bot, isFood) < config.foodForTrip) {
      await base.leave()
      try {
        await huntFood(bot, config.foodForTrip)
      } catch (e) {
        agent.log(`食料集め: ${e.message}`, false)
      }
      await cookFood()
    }
    if (count(bot, isBuild) < 32) await base.withdraw(isBuild, 32 - count(bot, isBuild), '遠征の準備')
    if (count(bot, isBuild) < 32) {
      await base.leave()
      await mineCobblestone(bot, 32)
    }
    if (count(bot, isLog) + count(bot, isPlanks) / 4 < 3) await base.withdraw(isLog, 4, '遠征の準備')
    if (count(bot, isLog) + count(bot, isPlanks) / 4 < 3) {
      await base.leave()
      await gatherLogs(bot, 4)
    }
  }

  // 生肉はかまどで焼いてから持っていく
  async function cookFood () {
    if (!base.hasFurnace()) return
    for (const raw of Object.keys(RAW_MEAT)) {
      if (has(bot, raw)) await base.smelt(raw, count(bot, raw))
    }
  }

  // ダイヤが集まったらダイヤの道具を作る（チェストにしまったダイヤも使う）
  async function craftDiamondTools () {
    const needed = (hasTool(bot, 'pickaxe', 'diamond') ? 0 : 3) + (hasTool(bot, 'sword', 'diamond') ? 0 : 2)
    if (needed > count(bot, 'diamond') && count(bot, 'diamond') + base.chestCount('diamond') >= Math.min(needed, 3)) {
      await base.withdraw('diamond', needed - count(bot, 'diamond'), 'ダイヤの道具')
    }
    if (count(bot, 'diamond') >= 3 && !hasTool(bot, 'pickaxe', 'diamond')) {
      await ensureSticks(bot, 2)
      await craftItem(bot, 'diamond_pickaxe')
      agent.log('ダイヤモンドのツルハシを作りました！')
    }
    if (count(bot, 'diamond') >= 2 && !hasTool(bot, 'sword', 'diamond')) {
      await ensureSticks(bot, 1)
      await craftItem(bot, 'diamond_sword')
      agent.log('ダイヤモンドの剣を作りました！')
    }
  }

  return {
    name: 'ダイヤモンド採掘の遠征',
    repeat: true,
    timeoutMs: (config.tripMinutes + 20) * 60 * 1000, // 遠征＋準備＋帰り道
    run: async () => {
      // ダイヤモンドは鉄のツルハシ以上でないと回収できない
      if (!hasTool(bot, 'pickaxe', 'iron')) {
        agent.log('鉄のツルハシがまだないので、少し待ってから準備をやり直します', false)
        agent.holdStill(25000)
        await sleep(20000)
        return
      }
      // 再起動したら地下の採掘場所にいた → 準備は済んでいるのでそのまま続ける
      const underground = base.origin && bot.entity.position.y < base.origin.y - 10
      if (underground) {
        agent.log('地下にいるので、そのまま採掘を続けます')
      } else {
        await prepare()
        await base.leave()
      }

      const start = Date.now()
      const before = count(bot, 'diamond')
      const shouldStop = () =>
        Date.now() - start > config.tripMinutes * 60 * 1000 || freeSlots(bot) < 3

      agent.log('ダイヤモンドを探しに地下へ向かいます')
      try {
        await mineDeep(bot, agent, {
          ores: DIAMOND_ORES, item: 'diamond', target: before + 5,
          y: config.diamondY, label: 'ダイヤモンド', shouldStop
        })
      } catch (e) {
        // 戦闘による中断はやり直し。それ以外は今回の遠征を切り上げて帰る
        if (agent.interruptedSince(start)) throw e
        agent.log(`採掘を切り上げます: ${e.message}`, false)
      }

      const gained = count(bot, 'diamond') - before
      if (gained > 0) {
        const total = agent.memory.get('diamondsTotal', 0) + gained
        agent.memory.set('diamondsTotal', total)
        agent.log(`ダイヤモンドを ${gained} 個見つけました！（累計 ${total} 個）`)
        agent.memory.journal('diamond', `ダイヤモンドを ${gained} 個入手（累計 ${total}）`, bot.entity.position)
      } else {
        agent.log('今回はダイヤモンドが見つかりませんでした')
      }

      agent.log('拠点に戻ります')
      await base.enter()
      await craftDiamondTools()
      await base.deposit()
    }
  }
}

module.exports = { buildPlan, buildRoutine }
