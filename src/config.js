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
  // 空腹度がこれ未満なら食べる
  eatBelowFood: 14,
  // 行動ログをゲーム内チャットにも流すか
  chatLog: process.env.CHAT_LOG !== '0'
}
