// 再起動しても覚えておきたい情報（拠点の座標など）を JSON に保存する簡易メモリ。
const fs = require('fs')
const path = require('path')

const FILE = path.join(__dirname, '..', 'data', 'memory.json')

class Memory {
  constructor () {
    this.data = {}
    try {
      this.data = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    } catch (_) {
      this.data = {}
    }
  }

  get (key, fallback = undefined) {
    return key in this.data ? this.data[key] : fallback
  }

  set (key, value) {
    this.data[key] = value
    this.save()
  }

  save () {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(this.data, null, 2))
  }
}

module.exports = { Memory }
