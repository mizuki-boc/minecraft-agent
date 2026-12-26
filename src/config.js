// 接続設定と挙動パラメータ。環境変数で上書きできます。
module.exports = {
  host: process.env.MC_HOST || 'localhost',
  port: Number(process.env.MC_PORT || 25565),
  username: process.env.MC_USERNAME || 'Andy',
  // サーバーのバージョンに合わせて固定するのがおすすめ（例: '1.21.4'）。空なら自動判定。
  version: process.env.MC_VERSION || undefined,
  auth: process.env.MC_AUTH || 'offline',

  // 拠点建設に必要な丸石の目安（5x5x4 の小屋 + 予備）
  cobblestoneForBase: Number(process.env.COBBLE_FOR_BASE || 90),
  // 反撃対象を探す半径（スケルトンの矢を考えて広め）
  counterAttackRadius: 16,
  // 体力がこれ以下になったら戦わずに逃げる（20 = 満タン、8 = ハート4つ）
  fleeHealth: Number(process.env.FLEE_HEALTH || 8),
  // 空腹度がこれ未満なら食べる
  eatBelowFood: 14,
  // 鉄・ダイヤモンドを探しに行く高さ（ダイヤは -59 付近が多いが、溶岩湖を避けて少し上）
  ironY: Number(process.env.IRON_Y || 16),
  diamondY: Number(process.env.DIAMOND_Y || -53),
  // 1回の採掘遠征の制限時間（分）。終わったら拠点に戻ってチェストに格納する
  tripMinutes: Number(process.env.TRIP_MINUTES || 10),
  // 遠征前に持っておく食料の数
  foodForTrip: 8,
  // 行動ログをゲーム内チャットにも流すか
  chatLog: process.env.CHAT_LOG !== '0'
}
