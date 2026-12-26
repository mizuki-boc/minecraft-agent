// 拠点：5x5x4 の丸石の小屋。内部 3x3 にベッド・チェスト・たいまつを置く。
//
//   上から見た図（北が上 = -Z）
//
//     z=-3   . . O . .      O: 出入口の外側（ここに立って扉ブロックを掘る）
//     z=-2   # # D # #      D: 出入口の栓（丸石2段。出入りのたびに掘って塞ぐ）
//     z=-1   # F H C #      H: 定位置（ボットが立つ場所）  C: チェスト  F: かまど
//     z= 0   # . B . #      B: ベッド（足側）
//     z=+1   # T B . #      B: ベッド（頭側）            T: たいまつ
//     z=+2   # # # # #
//           x=-2 ... +2
//
// 床(y-1)・壁(y..y+2)・屋根(y+3) をすべて丸石で埋める。
const { Vec3 } = require('vec3')
const { count, findItem, isBuildBlock, isFood, hasTool, sleep, withTimeout } = require('./util')
const { goToBlock } = require('./skills/movement')
const { placeAt, digAt, isAir, isSolid, isLiquid } = require('./skills/build')
const { mineCobblestone } = require('./skills/gather')
const { smelt } = require('./skills/craft')

const R = 2 // 外壁までの距離（5x5）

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
  return 0
}

class Base {
  constructor (bot, memory) {
    this.bot = bot
    this.memory = memory
    const o = memory.get('base')
    this.origin = o ? new Vec3(o.x, o.y, o.z) : null
    this.built = memory.get('baseBuilt', false)
  }

  at (dx, dy, dz) { return this.origin.offset(dx, dy, dz) }
  get homeSpot () { return this.at(0, 0, -1) }
  get outsideSpot () { return this.at(0, 0, -3) }
  get plugCells () { return [this.at(0, 0, -2), this.at(0, 1, -2)] }
  get bedFoot () { return this.at(0, 0, 0) }
  get bedHead () { return this.at(0, 0, 1) }
  get chestPos () { return this.at(1, 0, -1) }
  get torchPos () { return this.at(-1, 0, 1) }
  get furnacePos () { return this.at(-1, 0, -1) }

  // 床・壁・屋根の全セル（建てる順番：床 → 壁を下から → 屋根を外周から）
  shellCells () {
    const floor = []
    const walls = [[], [], []]
    const roof = []
    for (let dx = -R; dx <= R; dx++) {
      for (let dz = -R; dz <= R; dz++) {
        floor.push(this.at(dx, -1, dz))
        if (Math.abs(dx) === R || Math.abs(dz) === R) {
          for (let dy = 0; dy < 3; dy++) walls[dy].push(this.at(dx, dy, dz))
        }
        roof.push({ pos: this.at(dx, 3, dz), ring: Math.max(Math.abs(dx), Math.abs(dz)) })
      }
    }
    roof.sort((a, b) => b.ring - a.ring)
    return [...floor, ...walls.flat(), ...roof.map(r => r.pos)]
  }

  interiorCells () {
    const cells = []
    for (let dy = 2; dy >= 0; dy--) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) cells.push(this.at(dx, dy, dz))
      }
    }
    return cells
  }

  // 採掘やパス探索で壊してはいけない場所か
  isProtected (pos) {
    if (!this.origin) return false
    const d = pos.minus(this.origin)
    if (Math.abs(d.x) > R || Math.abs(d.z) > R || d.y < -1 || d.y > 3) return false
    const shell = d.y === -1 || d.y === 3 || Math.abs(d.x) === R || Math.abs(d.z) === R
    if (shell) return true
    return [this.bedFoot, this.bedHead, this.chestPos, this.torchPos, this.furnacePos].some(p => p.equals(pos))
  }

  isInside () {
    if (!this.origin || !this.built) return false
    const d = this.bot.entity.position.floored().minus(this.origin)
    return Math.abs(d.x) <= 1 && Math.abs(d.z) <= 1 && d.y >= 0 && d.y <= 1
  }

  hasBed () { return this.built && this.bot.isABed(this.bot.blockAt(this.bedFoot)) }
  hasChest () { return this.built && this.bot.blockAt(this.chestPos)?.name === 'chest' }
  hasTorch () { return this.built && this.bot.blockAt(this.torchPos)?.name === 'torch' }
  hasFurnace () { return this.built && this.bot.blockAt(this.furnacePos)?.name === 'furnace' }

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

  // 欠けた壁などを埋め直す（クリーパーに壊された、など）
  async repair () {
    const bot = this.bot
    const missing = this.missingBlocks()
    if (!missing) return
    bot.agent?.log(`拠点のブロックが ${missing} 個欠けているので修理します`)
    if (count(bot, isBuildBlock) < missing + 4) await mineCobblestone(bot, missing + 4)
    await this.enter()
    await goToBlock(bot, this.homeSpot)
    for (const p of this.shellCells()) {
      if (!this.needsPlacing(bot.blockAt(p))) continue
      try {
        await placeAt(bot, p, isBuildBlock, { allowMove: false })
      } catch (e) {
        bot.agent?.log(`修理できない場所があります: ${e.message}`, false)
      }
    }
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
   * その中から、整地・掘削・設置が少なく、近い場所を選ぶ。
   */
  chooseSite () {
    const bot = this.bot
    const me = bot.entity.position.floored()
    let best = null
    for (const columns of [R, 1]) { // まず厳しく（5x5全部の上が空）、だめなら内側3x3だけ
      for (let ox = -16; ox <= 16; ox += 2) {
        for (let oz = -16; oz <= 16; oz += 2) {
          const sy = this.surfaceY(me.x + ox, me.z + oz)
          if (sy === null) continue
          const o = new Vec3(me.x + ox, sy + 1, me.z + oz)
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
          const interior = Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && dy <= 2
          if (interior) {
            if (!isAir(blk)) cost += 2
          } else if (this.needsPlacing(blk)) {
            cost += isAir(blk) ? 1 : 2
          }
        }
      }
    }
    if (!isAir(b(0, 0, -3)) || !isAir(b(0, 1, -3))) cost += 2
    return cost
  }

  // ---- 建設 ----
  async build () {
    const bot = this.bot
    if (!this.origin) {
      this.origin = this.chooseSite()
      this.memory.set('base', { x: this.origin.x, y: this.origin.y, z: this.origin.z })
      bot.agent?.log(`拠点の場所を (${this.origin.x}, ${this.origin.y}, ${this.origin.z}) に決めました`)
      this.memory.journal('base', '拠点の場所を決定', this.origin)
    }

    // 建材が足りなければ先に集める
    const isBuild = (n) => isBuildBlock(n)
    const need = this.requiredBlocks() + 4
    if (count(bot, isBuild) < need) {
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

    // 2) 床 → 壁 → 屋根の順に設置（すべて中心から手が届く）
    for (const p of this.shellCells()) {
      if (!this.needsPlacing(bot.blockAt(p))) continue
      if (!findItem(bot, isBuild)) throw new Error('建材が尽きました')
      await placeAt(bot, p, isBuild, { allowMove: false })
    }

    this.built = true
    this.memory.set('baseBuilt', true)
    this.memory.journal('base', `拠点が完成 (${this.origin.x}, ${this.origin.y}, ${this.origin.z})`, this.origin)
    bot.agent?.log('拠点が完成しました！')
  }

  // ---- 出入り ----
  async enter () {
    if (this.isInside()) return
    const bot = this.bot
    // 地下の採掘場所から帰ってくることもあるので、制限時間は長めに
    await goToBlock(bot, this.outsideSpot, 5 * 60 * 1000)
    for (const p of [...this.plugCells].reverse()) await digAt(bot, p)
    await goToBlock(bot, this.homeSpot)
    await this.seal()
  }

  async leave () {
    if (!this.isInside()) return
    const bot = this.bot
    for (const p of [...this.plugCells].reverse()) await digAt(bot, p)
    await goToBlock(bot, this.outsideSpot)
    await this.seal()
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
  async placeFurniture (itemMatch, pos) {
    await this.enter()
    await goToBlock(this.bot, this.homeSpot)
    await placeAt(this.bot, pos, itemMatch, { allowMove: false })
  }

  async placeBed () {
    const bed = findItem(this.bot, n => n.endsWith('_bed'))
    if (!bed) throw new Error('ベッドを持っていません')
    // 定位置(z=-1)から南(+Z)を向いて置くので、頭側が z=+1 に伸びる
    await this.placeFurniture(bed.name, this.bedFoot)
  }

  placeChest () { return this.placeFurniture('chest', this.chestPos) }
  placeTorch () { return this.placeFurniture('torch', this.torchPos) }
  placeFurnace () { return this.placeFurniture('furnace', this.furnacePos) }

  // 拠点のかまどで焼く
  async smelt (inputName, n) {
    if (!this.hasFurnace()) throw new Error('拠点にかまどがありません')
    await this.enter()
    await goToBlock(this.bot, this.homeSpot)
    return smelt(this.bot, this.bot.blockAt(this.furnacePos), inputName, n)
  }

  // ---- 収納 ----
  needsDeposit () {
    return this.bot.inventory.items().some(i =>
      count(this.bot, i.name) > keepAmount(i.name, this.bot))
  }

  async deposit () {
    if (!this.hasChest() || !this.needsDeposit()) return
    const bot = this.bot
    await this.enter()
    await goToBlock(bot, this.homeSpot)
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
      const contents = {}
      for (const item of chest.containerItems()) contents[item.name] = (contents[item.name] || 0) + item.count
      this.memory.set('chestContents', { t: Date.now(), items: contents })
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
