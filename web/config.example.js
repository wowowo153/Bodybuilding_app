// ローカルで試すときは、このファイルを config.js にコピーして値を入れる。
// 本番（GitHub Pages）では、デプロイ用ワークフローが Secrets から config.js を作る。
// publishable キーはブラウザに置いてよい公開用のキー。secret キーは絶対に入れないこと。
window.APP_CONFIG = {
  supabaseUrl: "https://xxxxxxxxxxxxxxxxxxxx.supabase.co",
  supabaseKey: "sb_publishable_xxxxxxxxxxxxxxxxxxxxxx",
};
