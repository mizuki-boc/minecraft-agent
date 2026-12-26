// 長期記憶：ワールドごとに data/worlds/<ワールドID>.json へ保存する。
//
// 保存するもの
//   - 拠点の座標・完成したか、採掘用の階段の一番下、ダイヤの累計など（get/set）
//   - 行動の記録（journal）：何をいつ始めて、終えて、失敗したか
//   - 最後のセッションの状態（lastSession）：最後の作業・位置・時刻
//
// ワールドID は「ホスト名 + シードのハッシュ + スポーン地点」から作るので、
// 別のワールドに接続しても前のワールドの記憶と混ざらない。
// （LAN 公開はポート番号が毎回変わるので、ポートは使わない）
//
// さらに「ワールドの経過時間」を指紋として保存し、同じIDなのに経過時間が
// 巻き戻っていたら（＝同じシードで作り直したワールド）、別のワールドとみなして記憶を分ける。
// 古い記憶は消さずに data/worlds/archive/ へ移す。
const fs = require('fs')
const path = require('path')

const DATA_DIR = path.join(__dirname, '..', 'data')
const WORLDS_DIR = path.join(DATA_DIR, 'worlds')
const ARCHIVE_DIR = path.join(WORLDS_DIR, 'archive')
const LEGACY_FILE = path.join(DATA_DIR, 'memory.json') // 以前のバージョンの保存先
const JOURNAL_MAX = 300

class Memory {
  constructor () {
    this.data = {}
    this.file = null
    this.worldId = null
    this.migrated = false
  }

  static makeWorldId (host, seedHash, spawnPoint) {
    const seed = seedHash ? String(seedHash).replace(/[^0-9a-zA-Z-]/g, '').slice(-10) : 'noseed'
    const sp = spawnPoint ? `${Math.round(spawnPoint.x)}_${Math.round(spawnPoint.z)}` : 'nospawn'
    return `${host}_${seed}_${sp}`.replace(/[^a-zA-Z0-9_.-]/g, '_')
  }

  // 1つ前のバージョンのワールドID（引き継ぎ用）
  static legacyWorldId (host, spawnPoint) {
    const sp = spawnPoint ? `${Math.round(spawnPoint.x)}_${Math.round(spawnPoint.z)}` : 'unknown'
    return `${host}_spawn_${sp}`.replace(/[^a-zA-Z0-9_.-]/g, '_')
  }

  /**
   * ワールドの記憶を読み込む。
   * @param worldId     このワールドのID
   * @param fingerprint { seedHash, age } ワールドの指紋
   * @param legacyIds   以前のバージョンのID（あれば引き継ぐ）
   */
  load (worldId, fingerprint = {}, legacyIds = []) {
    this.worldId = worldId
    this.file = path.join(WORLDS_DIR, `${worldId}.json`)
    this.resetReason = null
    let source = null

    if (fs.existsSync(this.file)) {
      this.data = readJson(this.file)
      source = 'file'
    } else {
      const legacy = legacyIds.map(id => path.join(WORLDS_DIR, `${id}.json`)).find(f => fs.existsSync(f))
      if (legacy) {
        this.data = readJson(legacy)
        fs.renameSync(legacy, this.file)
        source = 'legacy'
      } else if (fs.existsSync(LEGACY_FILE)) {
        this.data = readJson(LEGACY_FILE)
        fs.renameSync(LEGACY_FILE, LEGACY_FILE.replace(/\.json$/, '.migrated.json'))
        source = 'legacy'
      } else {
        this.data = {}
      }
    }
    this.migrated = source === 'legacy'

    // 指紋を照合：別のワールドなら記憶を分ける
    const old = this.data.fingerprint
    if (source && old) {
      if (old.seedHash && fingerprint.seedHash && old.seedHash !== fingerprint.seedHash) {
        this.resetReason = 'シードが違う'
      } else if (old.age && fingerprint.age && fingerprint.age + 1200 < old.age) {
        this.resetReason = 'ワールドの経過時間が巻き戻っている（作り直したワールド）'
      }
    }
    if (this.resetReason) {
      this.archive()
      this.data = {}
      this.migrated = false
    }

    this.data.worldId = worldId
    this.data.fingerprint = {
      seedHash: fingerprint.seedHash || old?.seedHash || null,
      age: Math.max(fingerprint.age || 0, this.resetReason ? 0 : (old?.age || 0))
    }
    this.save()
    return this
  }

  get isNewWorld () { return !this.data.lastSession && !this.migrated }

  // ワールドの経過時間を更新（次回の照合に使う）
  updateAge (age) {
    if (!age || !this.data.fingerprint) return
    this.data.fingerprint.age = Math.max(this.data.fingerprint.age || 0, age)
  }

  // 今の記憶を archive/ に退避する（消さない）
  archive () {
    if (!this.data || !Object.keys(this.data).length) return null
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = path.join(ARCHIVE_DIR, `${this.worldId}_${stamp}.json`)
    fs.writeFileSync(file, JSON.stringify(this.data, null, 2))
    return file
  }

  // 記憶をリセットする（!forget コマンドなど）。指紋だけは残す
  reset (reason) {
    this.archive()
    const fingerprint = this.data.fingerprint
    this.data = { worldId: this.worldId, fingerprint }
    this.resetReason = reason
    this.save()
  }

  // 拠点に関する記憶だけを消す（拠点が見つからないとき）
  forgetBase () {
    for (const key of ['base', 'baseBuilt', 'mine', 'chestContents']) delete this.data[key]
    this.save()
  }

  get (key, fallback = undefined) {
    return key in this.data ? this.data[key] : fallback
  }

  set (key, value) {
    this.data[key] = value
    this.save()
  }

  save () {
    if (!this.file) return
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    // 書き込み途中で落ちても壊れないよう、一時ファイルに書いてから置き換える
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2))
    fs.renameSync(tmp, this.file)
  }

  // ---- 行動の記録 ----
  journal (type, message, pos = null) {
    const list = this.data.journal || (this.data.journal = [])
    list.push({ t: Date.now(), type, msg: message, ...(pos ? { pos: roundPos(pos) } : {}) })
    if (list.length > JOURNAL_MAX) list.splice(0, list.length - JOURNAL_MAX)
    this.save()
  }

  recent (n = 5, filter = () => true) {
    return (this.data.journal || []).filter(filter).slice(-n)
  }
}

function readJson (file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    console.log(`記憶ファイルを読めませんでした（${file}）: ${e.message}`)
    return {}
  }
}

const roundPos = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })

// 「3分前」「2時間前」のような表示
function ago (t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return `${s}秒前`
  if (s < 3600) return `${Math.round(s / 60)}分前`
  if (s < 86400) return `${Math.round(s / 3600)}時間前`
  return `${Math.round(s / 86400)}日前`
}

module.exports = { Memory, ago, roundPos }
