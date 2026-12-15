# ボディメイク記録アプリ

食事（3区分）・体重・血圧を時刻付きで記録する PWA と、そのデータ基盤（Supabase）です。
設計は「食事・体組成記録アプリ 構成案」に沿っています。このリポジトリは開発ステップ1（最小構成）です。

## 構成

| 場所 | 中身 | どう動くか |
| --- | --- | --- |
| `web/` | PWA（画面）。ビルド不要の HTML / JavaScript | GitHub Pages で公開（`.github/workflows/pages.yml`） |
| `supabase/migrations/` | テーブル・RLS・集計ビューの定義 | main に入ると自動で Supabase に反映（`.github/workflows/supabase-deploy.yml`） |
| `supabase/functions/read-label/` | 栄養成分表示の写真を Gemini で読み取る Edge Function | 同上のワークフローでデプロイ |
| `supabase/functions/parse-meal/` | 「家でカレーライスとサラダ」のような文章を品目・量・栄養値に分ける Edge Function（保存はしない） | 同上 |
| `supabase/functions/lookup-jan/` | 未登録のJANの商品を、AIがメーカー公式・小売の商品ページから調べ、1包装当たりなど実際の単位で返す Edge Function（保存はしない） | 同上 |
| `analysis/` | 解析バッチ（ステップ3以降）。今は `gemini_models.py` だけ | GitHub Actions で定期実行する予定 |

### キーの置き場所

| キー | 置き場所 | ブラウザに出るか |
| --- | --- | --- |
| Supabase publishable キー（`sb_publishable_...`） | `web/config.js`（デプロイ時に Secrets から生成） | 出る。公開前提のキーで、データは RLS で守る |
| Supabase secret キー（`sb_secret_...`） | GitHub Secrets のみ。解析バッチ用 | 出ない |
| Gemini APIキー、モデル選定サービスのURL・トークン | Edge Function のシークレット（ワークフローが設定） | 出ない |

Gemini のモデル名はコードに書かず、モデル選定サービスから `low` / `middle` / `high` で取得します
（Edge Function は `supabase/functions/_shared/gemini_models.ts`、Python は `analysis/gemini_models.py`）。
404 が返ったら `reportFailure` / `report_failure` で報告して、代わりのモデルで再試行します。

## データの考え方

- 時刻はすべて `timestamptz`（タイムゾーン付き）で保存します。
- 「何日の記録か」は東京時間の午前4時を区切りに、ビューの中で `public.local_day()` が計算します。
- 区分B・Cのカテゴリは `classifications` に別で持ち、分類し直しても履歴が残ります。
- 外部連携は生のテーブルではなくビューを使います。
- 市販品（区分A）の栄養値は「serving_amount serving_unit 当たり」（例：100 g、1 個（50g））で持ちます。
  記録の `quantity` は「その単位の何倍食べたか」です（既定 1）。
- 文章で記録したとき、AIが公式の栄養成分を調べられた物（チェーン店のメニュー・市販品）は確定値として市販品（区分A、`products.source = web_official`）に登録します。
  料理クラスに入ってしまった物は、食品タブの「市販品に移す」（`dish_class_to_product`）で記録ごと区分Aに移せます。
- 推定値で記録した家庭料理・外食は料理クラス（`dish_classes`）の「1人前の基準値 × 何人前」で計算します。
  基準値はAI推定またはチェーン店の公式値で、実際の量とのずれは補正係数（`factor_estimates` の `scope = 'dish_class'`、
  値 = 実際 ÷ 基準）で後から埋めます。クラスは後から分離でき（`split_dish_class`）、分離したクラスは自分の係数ができるまで元のクラスの係数を引き継ぎます。
- 商品や店・メニューは「食品」タブで食べる前に登録しておけます。食事タブでは名称・メーカー・JAN・店名で検索して記録します。

| ビュー | 中身 |
| --- | --- |
| `v_intake_nutrients` | 食事1件ごとの栄養値（Aは表示値×数量、B・Cは代表値×量。補正係数はまだ掛けない） |
| `v_daily_intake` | 1日ごとの合計（区分別の内訳つき） |
| `v_dish_class_factor` | 料理クラスごとの補正係数（自分 → 分離元 → 分類 → B/C全体 → 1 の順に引き継ぐ） |
| `v_daily_class_intake` | 逆算用：1日ごと・料理クラスごとの「何人前食べたか」と基準値の合計 |
| `v_daily_body` | 1日ごとの体重（最初の測定と平均）と血圧（2回分を平均してから1日の平均） |

## ログインとデータの保護

- ログインは Supabase Auth のメールアドレス＋パスワードです。
- 利用者は自分1人なので、新規登録を止め、ダッシュボードで自分のアカウントだけを作ります。
- すべてのテーブルで RLS（行レベルセキュリティ）を有効にし、「ログインした本人の行だけ」読み書きできるようにしています。
  未ログインの状態では何も読めません。publishable キーが知られても、データは見えません。
- 解析バッチは secret キーで接続するので、RLS の制限を受けずに全データを読めます。

## 初回セットアップ（手作業が必要なもの）

### 1. Supabase のアクセストークンを GitHub Secrets に追加

マイグレーションと Edge Function を GitHub Actions から反映するのに使います。

1. https://supabase.com/dashboard/account/tokens を開き、「Generate new token」でトークンを作る
2. GitHub のリポジトリ → Settings → Secrets and variables → Actions → New repository secret
3. 名前 `SUPABASE_ACCESS_TOKEN`、値に作ったトークン（`sbp_...`）を入れて保存

### 2. 新規登録を止めて、自分のアカウントを作る（Supabase ダッシュボード）

1. Authentication → Sign In / Providers →「Allow new users to sign up」をオフにして保存
2. 同じ画面で Email プロバイダーが有効になっていることを確認
3. Authentication → Users →「Add user」→「Create new user」
   - メールアドレスとパスワードを入れ、「Auto Confirm User」にチェックして作成

### 3. GitHub Pages を有効にする

1. リポジトリ → Settings → Pages →「Build and deployment」の Source を「GitHub Actions」にする
2. 無料プランでは、Pages は公開リポジトリでしか使えません。非公開のままにしたい場合は GitHub Pro が必要です。
   公開しても、コードに秘密の値は含まれません（キーは Secrets から公開時に入れ、secret キーは使いません）。

### 4. 反映

main ブランチにマージすると、2つのワークフローが自動で動きます。
手動で動かす場合は Actions タブ →「Deploy Supabase」/「Deploy PWA to Pages」→「Run workflow」。

公開された URL（`https://<ユーザー名>.github.io/<リポジトリ名>/`）をスマホで開き、
ブラウザのメニューから「ホーム画面に追加」するとアプリのように使えます。

## ローカルで画面を試す

```sh
cp web/config.example.js web/config.js   # URL と publishable キーを入れる
python3 -m http.server -d web 8000       # http://localhost:8000 を開く
```

カメラ（JANの読み取り）は https か localhost でしか動きません。

## 使い方の要点

- **区分A（市販品）**：「JANを読む」で読み取り、登録済みならその場で記録。未登録なら登録画面が開くので、
  AIがJANでメーカー公式や小売の商品ページを調べて値を入れます（Amazon・楽天など自動取得を禁じているサイトは使いません）。
  値は「1袋」「1本」など実際に食べる単位で入ります。表示が100g当たりでも、1回で食べきる商品なら内容量で換算します。出典リンクと注意点が出るので、見比べて直してから登録します。
  見つからなければ「栄養成分表示を撮影して読み取る」で数値を入れます。2回目からは読むだけです。
  「よく食べる物」「直近」からは1タップで記録できます（数量は先に選ぶ）。
- **区分B（外食）**：店とメニューは初回だけ登録。メニューにはカテゴリ（ラーメン、定食など）を付けます。量は少・普通・大。
- **区分C（家の食事）**：役割（主食・主菜・副菜・汁物）→調理法→量（手のひら基準）。料理名は分かれば。
- **体重・血圧**：血圧は1回の測定で2回分を入力します。平均は解析側で計算します。
- **栄養**：「あなたの情報」（性別・生年月日・身長・活動量・目標）を入れると、1日の目標（エネルギー・PFC・食塩）と
  その日の食事の過不足を表示します。体重は記録の最新値を使います。計算式と出典は `web/targets.js` の先頭に書いています。
  目標値は保存せず毎回計算します（プロフィールは `profiles` テーブル）。
- 記録の直後に出る「取り消す」で、間違えた記録をすぐ消せます。履歴画面からも削除できます。

B・C の代表値（`supabase/migrations/20261209000100_seed_dish_taxonomy.sql`）は多めに寄せた初期値です。
実態とのずれは、ステップ3で体重の推移から逆算する補正係数で埋めます。
