// 拠点：7x7x4 の丸石の小屋。内部 5x5 にベッド・チェスト・かまど・作業台・たいまつを置く。
//
//   上から見た図（北が上 = -Z）
//
//     z=-4   . . . O . . .     O: 出入口の外側（ここに立って栓を掘る）
//     z=-3   # # # D # # #     D: 出入口（ドア。ドアを付けるまでは丸石2段の栓で塞ぐ）
//     z=-2   # F . H . C #     H: 定位置  F: かまど  C: チェスト
//     z=-1   # W . . . . #     W: 作業台
//     z= 0   # . . . . . #
//     z=+1   # . . S B B #     B: ベッド（足側 x=1、頭側 x=2）  S: ベッドを置くときに立つ場所
//     z=+2   # T . . . . #     T: たいまつ
//     z=+3   # # # # # # #
//           x=-3 ....... +3
//
// 床(y-1)・壁(y..y+2)・屋根(y+3) をすべて丸石で埋める（約170個）。
// 家具のまわりに空きマスを多く残し、作業台を置いたり歩いたりできるようにしている。
//
// 以前のバージョンの 5x5 の拠点（内部3x3）は狭くて家具を置けないので、
// チェストの中身を運び出してから、新しい拠点を建てる。
const { Vec3 } = require('vec3')
const { count, findItem, isBuildBlock, isFood, hasTool, sleep, withTimeout } = require('./util')
const { goToBlock } = require('./skills/movement')
const { placeAt, digAt, isAir, isSolid, isLiquid } = require('./skills/build')
const { mineCobblestone } = require('./skills/gather')
const { smelt } = require('./skills/craft')

// チェストに入れずに手元に残しておく量
function keepAmount (name, bot) {
  if (/_(pickaxe|axe|sword|shovel|hoe)$/.test(name) || name === 'shears') return Infinity
  if (isFood(name)) return Infinity // 遠征用の食料
  // 道具がそろうまでは材料を手元に残す
  const ironToolsDone = bot && hasTool(bot, 'pickaxe', 'iron') && hasTool(bot, 'sword', 'iron')
  const diamondToolsDone = bot && hasTool(bot, 'pickaxe', 'diamond') && hasTool(bot, 'sword', 'diamond')
  if (name === 'raw_iron' || name === 'iron_ingot') return ironToolsDone ? 0 : 5
  if (name === 'diamond') return diamondToolsDone ? 0 : 5
  if (name === 'crafting_table') return 1
  if (isBuildBlock(name)) return 24 // 出入口の栓・足場用
  if (name === 'torch') return 32 // 地下で使う
  if (name === 'stick') return 8
  if (name.endsWith('_planks')) return 8
  if (name.endsWith('_log')) return 8
  if (name === 'coal' || name === 'charcoal') return 8 // たいまつ・かまどの燃料
  if (name.endsWith('_bed') || name === 'chest') return 1
  if (name.endsWith('_door')) return 1 // 壊されたときの付け直し用
  return 0
}

const R = 3 // 外壁までの距離（7x7）
const IN = R - 1 // 内部の広さ（中心から 2 = 5x5）
const BASE_VERSION = 2

class Base {
  constructor (bot, memory) {
    this.bot = bot
    this.memory = memory
    // 以前のバージョンの狭い拠点 → 「旧拠点」として覚え直し、新しい拠点を建てる
    if (memory.get('baseBuilt') && memory.get('baseVersion', 1) < BASE_VERSION) {
      memory.set('legacyBase', memory.get('base'))
      delete memory.data.base
      delete memory.data.baseBuilt
      delete memory.data.chestContents
      memory.save()
    }
    const o = memory.get('base')
    this.origin = o ? new Vec3(o.x, o.y, o.z) : null
    this.built = memory.get('baseBuilt', false)
    const lg = memory.get('legacyBase')
    this.legacy = lg ? new Vec3(lg.x, lg.y, lg.z) : null
  }

  at (dx, dy, dz) { return this.origin.offset(dx, dy, dz) }
  get homeSpot () { return this.at(0, 0, -IN) }
  get outsideSpot () { return this.at(0, 0, -(R + 1)) }
  get plugCells () { return [this.at(0, 0, -R), this.at(0, 1, -R)] }
  get doorPos () { return this.at(0, 0, -R) } // ドアの下半分（上半分は y+1）
  get doorInstalled () { return this.memory.get('doorInstalled', false) }
  get furnacePos () { return this.at(-2, 0, -2) }
  get chestPos () { return this.at(2, 0, -2) }
  get tablePos () { return this.at(-2, 0, -1) }
  get bedFoot () { return this.at(1, 0, 1) }
  get bedHead () { return this.at(2, 0, 1) }
  get bedStand () { return this.at(0, 0, 1) } // ここから東(+X)を向いて置くと、頭側が x=2 に伸びる
  get torchPos () { return this.at(-2, 0, 2) }
  get furniture () { return [this.furnacePos, this.chestPos, this.tablePos, this.bedFoot, this.bedHead, this.torchPos] }

  // 床・壁・屋根を、建てる順番ごとのグループで返す（床 → 壁を下から → 屋根を外周から）
  shellPhases () {
    const floorIn = []
    const floorOut = []
    const walls = [[], [], []]
    const roof = [[], [], [], []] // ring 3,2,1,0
    for (let dx = -R; dx <= R; dx++) {
      for (let dz = -R; dz <= R; dz++) {
        const ring = Math.max(Math.abs(dx), Math.abs(dz))
        ;(ring <= IN ? floorIn : floorOut).push(this.at(dx, -1, dz))
        if (ring === R) {
          for (let dy = 0; dy < 3; dy++) {
            const p = this.at(dx, dy, dz)
            if (this.origin && this.doorInstalled && this.isDoorway(p)) continue // ドアの場所
            walls[dy].push(p)
          }
        }
        roof[R - ring].push(this.at(dx, 3, dz))
      }
    }
    return [floorIn, floorOut, ...walls, ...roof]
  }

  shellCells () { return this.shellPhases().flat() }

  // 出入口のマス（ドアを付けたあとは、丸石で埋める対象から外す）
  isDoorway (pos) { return this.plugCells.some(p => p.equals(pos)) }

  interiorCells () {
    const cells = []
    for (let dy = 2; dy >= 0; dy--) {
      for (let dx = -IN; dx <= IN; dx++) {
        for (let dz = -IN; dz <= IN; dz++) cells.push(this.at(dx, dy, dz))
      }
    }
    return cells
  }

  // 7x7 は中心から全部には手が届かないので、内部の4か所（四隅寄り）に立ち位置を分ける
  standFor (pos) {
    const d = pos.minus(this.origin)
    return this.at(d.x >= 0 ? 1 : -1, 0, d.z >= 0 ? 1 : -1)
  }

  // 採掘やパス探索で壊してはいけない場所か
  isProtected (pos) {
    if (!this.origin) return false
    const d = pos.minus(this.origin)
    if (Math.abs(d.x) > R || Math.abs(d.z) > R || d.y < -1 || d.y > 3) return false
    const shell = d.y === -1 || d.y === 3 || Math.abs(d.x) === R || Math.abs(d.z) === R
    if (shell) return true
    return this.furniture.some(p => p.equals(pos))
  }

  // 拠点とそのまわり（壁から2ブロック、床下8ブロック、屋根上3ブロック）か。
  // ここの地面や岩は拠点を支えているので、資材として掘らない
  isNearBase (pos, margin = 2) {
    if (!this.origin) return false
    const d = pos.minus(this.origin)
    return Math.abs(d.x) <= R + margin && Math.abs(d.z) <= R + margin && d.y >= -9 && d.y <= 6
  }

  isInside () {
    if (!this.origin || !this.built) return false
    const d = this.bot.entity.position.floored().minus(this.origin)
    return Math.abs(d.x) <= IN && Math.abs(d.z) <= IN && d.y >= 0 && d.y <= 1
  }

  hasBed () { return this.built && this.bot.isABed(this.bot.blockAt(this.bedFoot)) }
  hasChest () { return this.built && this.bot.blockAt(this.chestPos)?.name === 'chest' }
  hasTorch () { return this.built && this.bot.blockAt(this.torchPos)?.name === 'torch' }
  hasFurnace () { return this.built && this.bot.blockAt(this.furnacePos)?.name === 'furnace' }
  hasTable () { return this.built && this.bot.blockAt(this.tablePos)?.name === 'crafting_table' }
  hasDoor () {
    const n = this.built ? this.bot.blockAt(this.doorPos)?.name : null
    return !!n && n.endsWith('_door') && !n.includes('trapdoor')
  }

  // 埋める必要があるセル（空気・草花・葉っぱ）
  needsPlacing (block) {
    return !isSolid(block) || block.name.includes('leaves')
  }

  requiredBlocks () {
    return this.shellCells().filter(p => this.needsPlacing(this.bot.blockAt(p))).length
  }

  // 完成した拠点の壁・床・屋根で欠けているブロックの数（チャンク未読み込みなら null）
  missingBlocks () {
    if (!this.built || !this.origin) return 0
    let missing = 0
    for (const p of this.shellCells()) {
      const b = this.bot.blockAt(p)
      if (!b) return null
      if (this.needsPlacing(b)) missing++
    }
    return missing
  }

  /**
   * 壁・床・屋根のブロックを、建てる順番どおりに置く。
   * グループごとに、内部の4つの立ち位置を回りながら手の届くものを置く。
   */
  async placeShell ({ tolerant = false } = {}) {
    const bot = this.bot
    const isBuild = (n) => isBuildBlock(n)
    const phases = this.shellPhases()
    for (let i = 0; i < phases.length; i++) {
      const phase = phases[i]
      const byStand = new Map()
      for (const p of phase) {
        if (!this.needsPlacing(bot.blockAt(p))) continue
        // 内側の床は中心から置く（立ち位置の足元が抜けていることがあるため）
        const stand = i === 0 ? this.origin : this.standFor(p)
        const k = `${stand.x},${stand.z}`
        if (!byStand.has(k)) byStand.set(k, { stand, cells: [] })
        byStand.get(k).cells.push(p)
      }
      for (const { stand, cells } of byStand.values()) {
        await goToBlock(bot, stand, 30000)
        for (const p of cells) {
          if (!this.needsPlacing(bot.blockAt(p))) continue
          if (!findItem(bot, isBuild)) throw new Error('建材が尽きました')
          try {
            await placeAt(bot, p, isBuild, { allowMove: false })
          } catch (e) {
            if (!tolerant) throw e
            bot.agent?.log(`置けない場所があります: ${e.message}`, false)
          }
        }
      }
    }
  }

  // 欠けた壁などを埋め直す（クリーパーに壊された、など）
  async repair () {
    const bot = this.bot
    const missing = this.missingBlocks()
    if (!missing) return
    bot.agent?.log(`拠点のブロックが ${missing} 個欠けているので修理します`)
    if (count(bot, isBuildBlock) < missing + 4) await this.withdraw(isBuildBlock, missing + 4 - count(bot, isBuildBlock), '修理')
    if (count(bot, isBuildBlock) < missing + 4) await mineCobblestone(bot, missing + 4)
    await this.enter()
    await this.placeShell({ tolerant: true })
    this.memory.journal('base', '拠点を修理しました', this.origin)
  }

  // (x, z) の地表の高さ（一番上の地面ブロックの y）。水面なら null
  surfaceY (x, z) {
    const bot = this.bot
    const top = Math.min(Math.floor(bot.entity.position.y) + 96, 319)
    const bottom = Math.max(Math.floor(bot.entity.position.y) - 64, -64)
    for (let y = top; y >= bottom; y--) {
      const b = bot.blockAt(new Vec3(x, y, z))
      if (!b || isAir(b)) continue
      if (isLiquid(b)) return null
      if (b.name.includes('leaves') || b.name.endsWith('_log')) continue // 木は地面ではない
      if (isSolid(b)) return y
    }
    return null
  }

  // o を床の高さとする小屋の上が、空まで開けているか（地下・洞窟・木の下ではないか）
  // columns: 調べる範囲（R=外周まで、1=内側3x3だけ）
  skyOpen (o, columns = R) {
    for (let dx = -columns; dx <= columns; dx++) {
      for (let dz = -columns; dz <= columns; dz++) {
        for (let dy = 4; dy <= 64; dy++) {
          const b = this.bot.blockAt(o.offset(dx, dy, dz))
          if (!b) break // 世界の上端・未読み込み
          if (!isAir(b)) return false
        }
      }
    }
    return true
  }

  // 完成済みの拠点が地上にあるか（チャンク未読み込みなら null）
  hasSkyAccess () {
    if (!this.origin || !this.built) return null
    if (!this.bot.blockAt(this.at(0, 4, 0))) return null
    return this.skyOpen(this.origin, 1)
  }

  /**
   * 拠点を建てる場所を選ぶ。必ず「地上」（真上が空まで開けている場所）にする。
   * 地下や洞窟の中にいても、その真上の地表を基準に探す。
   * その中から、整地・掘削・設置が少なく、近い場所を選ぶ。旧拠点とは重ならないようにする。
   */
  chooseSite () {
    const bot = this.bot
    const me = bot.entity.position.floored()
    const avoid = [this.legacy, ...this.memory.get('oldBases', []).map(b => new Vec3(b.x, b.y, b.z))].filter(Boolean)
    let best = null
    for (const columns of [R, 1]) { // まず厳しく（7x7全部の上が空）、だめなら内側3x3だけ
      for (let ox = -20; ox <= 20; ox += 2) {
        for (let oz = -20; oz <= 20; oz += 2) {
          const x = me.x + ox
          const z = me.z + oz
          if (avoid.some(a => Math.abs(a.x - x) <= R + 4 && Math.abs(a.z - z) <= R + 4)) continue
          const sy = this.surfaceY(x, z)
          if (sy === null) continue
          const o = new Vec3(x, sy + 1, z)
          const cost = this.siteCost(o)
          if (cost === null || !this.skyOpen(o, columns)) continue
          const total = cost + Math.sqrt(ox * ox + oz * oz) * 0.1
          if (!best || total < best.total) best = { o, total }
        }
      }
      if (best) return best.o
    }
    throw new Error('地上に拠点を建てられる場所が見つかりません')
  }

  siteCost (o) {
    const b = (dx, dy, dz) => this.bot.blockAt(o.offset(dx, dy, dz))
    if (!isSolid(b(0, -1, 0))) return null // 中心の足元は地面であること
    let cost = 0
    for (let dx = -R; dx <= R; dx++) {
      for (let dz = -R; dz <= R; dz++) {
        const floor = b(dx, -1, dz)
        if (!floor || isLiquid(floor)) return null
        if (!isSolid(floor)) cost += 1
        for (let dy = 0; dy <= 3; dy++) {
          const blk = b(dx, dy, dz)
          if (!blk || isLiquid(blk)) return null
          const interior = Math.abs(dx) <= IN && Math.abs(dz) <= IN && dy <= 2
          if (interior) {
            if (!isAir(blk)) cost += 2
          } else if (this.needsPlacing(blk)) {
            cost += isAir(blk) ? 1 : 2
          }
        }
      }
    }
    if (!isAir(b(0, 0, -(R + 1))) || !isAir(b(0, 1, -(R + 1)))) cost += 2
    return cost
  }

  // ---- 建設 ----
  async build () {
    const bot = this.bot
    if (!this.origin) {
      this.origin = this.chooseSite()
      this.memory.set('base', { x: this.origin.x, y: this.origin.y, z: this.origin.z })
      this.memory.set('baseVersion', BASE_VERSION)
      bot.agent?.log(`拠点の場所を (${this.origin.x}, ${this.origin.y}, ${this.origin.z}) に決めました`)
      this.memory.journal('base', '拠点の場所を決定', this.origin)
    }

    // 建材が足りなければ先に集める
    const need = this.requiredBlocks() + 4
    if (count(bot, isBuildBlock) < need && this.hasChest()) {
      await this.withdraw(isBuildBlock, need - count(bot, isBuildBlock), '建材')
    }
    if (count(bot, isBuildBlock) < need) {
      bot.agent?.log(`建材が足りないので丸石を集めます（必要: ${need}）`)
      await mineCobblestone(bot, need)
    }

    await goToBlock(bot, this.origin, 5 * 60 * 1000) // 地下から地上へ戻ることもあるので長め
    bot.agent?.log('拠点を建設します')

    // 1) 内部を空ける / 壁・屋根の位置の草や葉を取り除く
    for (const p of this.interiorCells()) {
      if (p.equals(this.origin) || p.equals(this.origin.offset(0, 1, 0))) continue
      if (this.isProtected(p)) continue // ベッド・チェストなどの家具は壊さない
      if (!isAir(bot.blockAt(p))) await digAt(bot, p)
    }
    for (const p of this.shellCells()) {
      const blk = bot.blockAt(p)
      if (!isAir(blk) && !isLiquid(blk) && this.needsPlacing(blk)) await digAt(bot, p)
    }

    // 2) 床 → 壁 → 屋根の順に設置
    await this.placeShell()

    this.built = true
    this.memory.set('baseBuilt', true)
    this.memory.set('baseVersion', BASE_VERSION)
    this.memory.journal('base', `拠点が完成 (${this.origin.x}, ${this.origin.y}, ${this.origin.z})`, this.origin)
    bot.agent?.log('拠点が完成しました！')
  }

  // ---- 旧拠点からの引っ越し ----
  // 以前のバージョンの 5x5 拠点のチェストから、中身をできるだけ運び出す
  async evacuateLegacy () {
    const bot = this.bot
    const o = this.legacy
    if (!o) return
    const outside = o.offset(0, 0, -3)
    const plug = [o.offset(0, 1, -2), o.offset(0, 0, -2)]
    const home = o.offset(0, 0, -1)
    const chestPos = o.offset(1, 0, -1)
    bot.agent?.log(`旧拠点 (${o.x}, ${o.y}, ${o.z}) から荷物を運び出します`)
    await goToBlock(bot, outside, 5 * 60 * 1000)
    for (const p of plug) await digAt(bot, p)
    await goToBlock(bot, home, 30000)
    const taken = []
    if (bot.blockAt(chestPos)?.name === 'chest') {
      const chest = await withTimeout(bot.openContainer(bot.blockAt(chestPos)), 15000, 'チェストを開く')
      try {
        for (const item of chest.containerItems()) {
          if (bot.inventory.emptySlotCount() <= 1) {
            bot.agent?.log('持ち物がいっぱいなので、残りは旧拠点に置いておきます')
            break
          }
          try {
            await chest.withdraw(item.type, null, item.count)
            taken.push(`${item.name}×${item.count}`)
          } catch (_) {}
          await sleep(100)
        }
      } finally {
        chest.close()
      }
    }
    if (taken.length) bot.agent?.log(`旧拠点から運び出しました: ${taken.join(', ')}`)
    const old = this.memory.get('oldBases', [])
    old.push({ x: o.x, y: o.y, z: o.z })
    this.memory.set('oldBases', old)
    delete this.memory.data.legacyBase
    this.memory.save()
    this.memory.journal('base', '旧拠点から引っ越した', o)
    this.legacy = null
  }

  // ---- 出入り ----
  // ドアがあればドアを開けて通り、閉める。なければ丸石の栓を掘って通り、塞ぐ
  async enter () {
    if (this.isInside()) return
    const bot = this.bot
    // 地下の採掘場所から帰ってくることもあるので、制限時間は長めに
    await goToBlock(bot, this.outsideSpot, 5 * 60 * 1000)
    if (this.hasDoor()) {
      await this.setDoor(true)
      await this.walkThrough([this.doorPos, this.homeSpot])
      await this.setDoor(false)
      return
    }
    for (const p of [...this.plugCells].reverse()) await digAt(bot, p)
    await goToBlock(bot, this.homeSpot)
    await this.seal()
  }

  async leave () {
    if (!this.isInside()) return
    const bot = this.bot
    await goToBlock(bot, this.homeSpot)
    if (this.hasDoor()) {
      await this.setDoor(true)
      await this.walkThrough([this.doorPos, this.outsideSpot])
      await this.setDoor(false)
      return
    }
    for (const p of [...this.plugCells].reverse()) await digAt(bot, p)
    await goToBlock(bot, this.outsideSpot)
    await this.seal()
  }

  // ドアを開ける(true) / 閉める(false)
  async setDoor (open) {
    const bot = this.bot
    for (let i = 0; i < 3; i++) {
      const door = bot.blockAt(this.doorPos)
      if (!door || !door.name.endsWith('_door')) return
      const isOpen = door.getProperties?.().open === true || door.getProperties?.().open === 'true'
      if (isOpen === open) return
      await bot.lookAt(this.doorPos.offset(0.5, 0.5, 0.5), true)
      await bot.activateBlock(door)
      await sleep(250)
    }
  }

  // 戸口を通るときはパス探索を使わず、まっすぐ歩く（ドアをパス探索が扱えないことがあるため）
  async walkThrough (cells) {
    const bot = this.bot
    for (const cell of cells) {
      const target = cell.offset(0.5, 0, 0.5)
      await bot.lookAt(target.offset(0, 1.6, 0), true)
      bot.setControlState('forward', true)
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const p = bot.entity.position
        if (Math.hypot(p.x - target.x, p.z - target.z) < 0.35) break
        await bot.lookAt(target.offset(0, 1.6, 0), true)
        await sleep(50)
      }
      bot.setControlState('forward', false)
    }
    await sleep(150)
    const p = bot.entity.position.floored()
    const last = cells[cells.length - 1]
    if (p.x !== last.x || p.z !== last.z) await goToBlock(bot, last, 10000) // ずれたら補正
  }

  // 拠点の出入口にドアを付ける（丸石の栓を外して、ドアを置く）
  async installDoor () {
    const bot = this.bot
    const door = findItem(bot, n => n.endsWith('_door') && !n.includes('trapdoor') && n !== 'iron_door')
    if (!door) throw new Error('ドアを持っていません')
    await this.enter()
    await goToBlock(bot, this.homeSpot)
    // 栓（丸石2段）を外す。上から
    for (const p of [...this.plugCells].reverse()) {
      if (!isAir(bot.blockAt(p)) && !bot.blockAt(p).name.endsWith('_door')) await digAt(bot, p)
    }
    // 定位置から北(-Z)を向いて、戸口の床の上に置く
    await placeAt(bot, this.doorPos, door.name, { allowMove: false })
    await sleep(300)
    if (!this.hasDoor()) throw new Error('ドアを置けませんでした')
    this.memory.set('doorInstalled', true)
    await this.setDoor(false)
    this.memory.journal('base', '拠点にドアを付けた', this.doorPos)
    bot.agent?.log('拠点にドアを付けました。これで出入りが楽になります')
  }

  async seal () {
    for (const p of this.plugCells) {
      if (isSolid(this.bot.blockAt(p))) continue
      if (!findItem(this.bot, isBuildBlock)) {
        this.bot.agent?.log('出入口を塞ぐ丸石がありません！', false)
        return
      }
      await placeAt(this.bot, p, isBuildBlock, { allowMove: false })
    }
  }

  // ---- 家具 ----
  // stand に立ってから pos に置く（置く場所は手の届く距離・視線の向きが大事）
  async placeFurniture (itemMatch, pos, stand = this.homeSpot) {
    const bot = this.bot
    await this.enter()
    // 置く場所に何か（自動で置いたたいまつ、置きっぱなしの作業台など）があればどける
    const current = bot.blockAt(pos)
    if (current && !isAir(current) && !this.isFurnitureBlock(current, pos)) await digAt(bot, pos)
    await goToBlock(bot, stand)
    await placeAt(bot, pos, itemMatch, { allowMove: false })
  }

  isFurnitureBlock (block, pos) {
    const want = new Map([
      [this.furnacePos, 'furnace'], [this.chestPos, 'chest'], [this.tablePos, 'crafting_table'], [this.torchPos, 'torch']
    ])
    for (const [p, name] of want) if (p.equals(pos)) return block.name === name
    return block.name.endsWith('_bed')
  }

  async placeBed () {
    const bed = findItem(this.bot, n => n.endsWith('_bed'))
    if (!bed) throw new Error('ベッドを持っていません')
    // 頭側のマスも空けておく
    const head = this.bot.blockAt(this.bedHead)
    if (head && !isAir(head) && !head.name.endsWith('_bed')) {
      await this.enter()
      await digAt(this.bot, this.bedHead)
    }
    await this.placeFurniture(bed.name, this.bedFoot, this.bedStand)
  }

  placeChest () { return this.placeFurniture('chest', this.chestPos) }
  placeTorch () { return this.placeFurniture('torch', this.torchPos) }
  placeFurnace () { return this.placeFurniture('furnace', this.furnacePos) }
  placeTable () { return this.placeFurniture('crafting_table', this.tablePos) }

  // 拠点のかまどで焼く
  async smelt (inputName, n) {
    if (!this.hasFurnace()) throw new Error('拠点にかまどがありません')
    await this.approach(this.furnacePos)
    return smelt(this.bot, this.bot.blockAt(this.furnacePos), inputName, n)
  }

  // ---- 家具を使う前の移動 ----
  // 家具（ベッド・チェスト・かまど・作業台）に手が届く、拠点内の立てるマスを選ぶ。
  // 家具のすぐ隣（上下左右）を優先し、なければ一番近いマス
  useSpot (target) {
    const bot = this.bot
    const spots = []
    for (let dx = -IN; dx <= IN; dx++) {
      for (let dz = -IN; dz <= IN; dz++) {
        const p = this.at(dx, 0, dz)
        if (this.isProtected(p)) continue // 家具のマス
        const feet = bot.blockAt(p)
        const head = bot.blockAt(p.offset(0, 1, 0))
        if (isSolid(feet) || isSolid(head)) continue
        const d = Math.abs(p.x - target.x) + Math.abs(p.z - target.z) // 横方向のマス数
        spots.push({ p, d })
      }
    }
    spots.sort((a, b) => a.d - b.d)
    return spots[0]?.p || this.homeSpot
  }

  /**
   * 家具を使えるところまで近づく。腕のリーチ（約4.5ブロック）と、
   * ベッドの「近くにいないと眠れない」制限（約3ブロック）を考えて、すぐ隣まで行く。
   * maxReach より近ければ動かない。
   */
  async approach (target, maxReach = 2.5) {
    const bot = this.bot
    await this.enter()
    const center = target.offset(0.5, 0.5, 0.5)
    const eye = bot.entity.position.offset(0, 1.62, 0)
    if (eye.distanceTo(center) <= maxReach + 1) return
    await goToBlock(bot, this.useSpot(target), 30000)
  }

  // ---- 取り出し ----
  // チェストに入っている（と記録されている）数。match はアイテム名か判定関数
  chestCount (match) {
    const m = typeof match === 'function' ? match : (n) => n === match
    const items = this.memory.get('chestContents')?.items || {}
    return Object.entries(items).filter(([n]) => m(n)).reduce((s, [, c]) => s + c, 0)
  }

  /**
   * チェストから取り出す。チェストに入っていなければ何もしない（拠点にも戻らない）。
   * 取り出した数を返す。
   */
  async withdraw (match, n, label = '') {
    if (!this.hasChest() || n <= 0 || this.chestCount(match) <= 0) return 0
    const m = typeof match === 'function' ? match : (x) => x === match
    const bot = this.bot
    await this.approach(this.chestPos)
    const chest = await withTimeout(bot.openContainer(bot.blockAt(this.chestPos)), 15000, 'チェストを開く')
    let taken = 0
    const names = []
    try {
      for (const item of chest.containerItems()) {
        if (taken >= n || bot.inventory.emptySlotCount() <= 1) break
        if (!m(item.name)) continue
        const k = Math.min(item.count, n - taken)
        try {
          await chest.withdraw(item.type, null, k)
          taken += k
          names.push(`${item.name}×${k}`)
        } catch (_) {}
        await sleep(100)
      }
      this.snapshotChest(chest)
    } finally {
      chest.close()
    }
    if (taken) {
      bot.agent?.log(`チェストから取り出しました: ${names.join(', ')}${label ? `（${label}）` : ''}`)
      this.memory.journal('withdraw', `チェストから取り出し: ${names.join(', ')}`)
    }
    return taken
  }

  snapshotChest (chest) {
    const contents = {}
    for (const item of chest.containerItems()) contents[item.name] = (contents[item.name] || 0) + item.count
    this.memory.set('chestContents', { t: Date.now(), items: contents })
  }

  // ---- 収納 ----
  needsDeposit () {
    return this.bot.inventory.items().some(i =>
      count(this.bot, i.name) > keepAmount(i.name, this.bot))
  }

  async deposit () {
    if (!this.hasChest() || !this.needsDeposit()) return
    const bot = this.bot
    await this.approach(this.chestPos)
    const chest = await withTimeout(bot.openContainer(bot.blockAt(this.chestPos)), 15000, 'チェストを開く')
    const stored = []
    try {
      const names = [...new Set(bot.inventory.items().map(i => i.name))]
      for (const name of names) {
        const excess = count(bot, name) - keepAmount(name, bot)
        if (excess <= 0) continue
        try {
          await chest.deposit(bot.registry.itemsByName[name].id, null, excess)
          stored.push(`${name}×${excess}`)
        } catch (e) {
          bot.agent?.log('チェストがいっぱいです', false)
          break
        }
        await sleep(100)
      }
      // チェストの中身を覚えておく（!chest で確認できる）
      this.snapshotChest(chest)
    } finally {
      chest.close()
    }
    if (stored.length) {
      bot.agent?.log(`チェストに格納: ${stored.join(', ')}`)
      this.memory.journal('deposit', `チェストに格納: ${stored.join(', ')}`)
    }
  }
}

module.exports = { Base, keepAmount }
