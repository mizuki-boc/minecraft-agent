// 長期記憶：ワールドごとに data/worlds/<ワールドID>.json へ保存する。
//
// 保存するもの
//   - 拠点の座標・完成したか、採掘用の階段の一番下、ダイヤの累計など（get/set）
//   - 行動の記録（journal）：何をいつ始めて、終えて、失敗したか
//   - 最後のセッションの状態（lastSession）：最後の作業・位置・時刻
//
// ワールドID はサーバーのホスト名とワールドのスポーン地点から作るので、
// 別のワールドに接続しても前のワールドの拠点と混ざらない。
// （LAN 公開はポート番号が毎回変わるので、ポートは使わない）
const fs = require('fs')
const path = require('path')

const DATA_DIR = path.join(__dirname, '..', 'data')
const WORLDS_DIR = path.join(DATA_DIR, 'worlds')
const LEGACY_FILE = path.join(DATA_DIR, 'memory.json') // 以前のバージョンの保存先
const JOURNAL_MAX = 300

class Memory {
  constructor () {
    this.data = {}
    this.file = null
    this.worldId = null
    this.migrated = false
  }

  static makeWorldId (host, spawnPoint) {
    const sp = spawnPoint ? `${Math.round(spawnPoint.x)}_${Math.round(spawnPoint.z)}` : 'unknown'
    return `${host}_spawn_${sp}`.replace(/[^a-zA-Z0-9_.-]/g, '_')
  }

  // ワールドの記憶を読み込む。初回で旧形式のファイルがあれば引き継ぐ
  load (worldId) {
    this.worldId = worldId
    this.file = path.join(WORLDS_DIR, `${worldId}.json`)
    if (fs.existsSync(this.file)) {
      this.data = readJson(this.file)
    } else if (fs.existsSync(LEGACY_FILE)) {
      this.data = readJson(LEGACY_FILE)
      fs.renameSync(LEGACY_FILE, LEGACY_FILE.replace(/\.json$/, '.migrated.json'))
      this.migrated = true
    } else {
      this.data = {}
    }
    this.data.worldId = worldId
    this.save()
    return this
  }

  get isNewWorld () { return !this.data.lastSession && !this.migrated }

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
