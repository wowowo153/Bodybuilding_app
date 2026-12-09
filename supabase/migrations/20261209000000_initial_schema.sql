-- =====================================================================
-- 初期スキーマ（開発ステップ1：最小構成）
--
-- 方針
--   * 時刻はすべて timestamptz。「何日の分か」はビューで計算する
--     （区切りは Asia/Tokyo の午前4時。public.local_day() を参照）
--   * すべてのテーブルに user_id を持たせ、RLS で「自分の行だけ」読み書きできる
--   * 分類（classifications）は生データ（intake_events.raw）から作り直せる派生情報
--   * 変更は列の追加を基本にする（連携先を壊さないため）
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1日の区切り
-- ---------------------------------------------------------------------
-- 東京時間の午前4時を1日の始まりとして、時刻 ts が属する日付を返す。
-- 例: 2026-12-10 01:30 JST → 2026-12-09
create or replace function public.local_day(ts timestamptz)
returns date
language sql
immutable
parallel safe
set search_path = ''
as $$
  select ((ts at time zone 'Asia/Tokyo') - interval '4 hours')::date
$$;

comment on function public.local_day(timestamptz) is
  '東京時間の午前4時を区切りとして、時刻が属する日付を返す';

-- updated_at を自動で更新する
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end
$$;

-- ---------------------------------------------------------------------
-- dish_taxonomy: 区分B・Cのカテゴリ階層（版管理）
--   user_id が null の行は全員共通の初期カテゴリ（読み取りのみ）
-- ---------------------------------------------------------------------
create table public.dish_taxonomy (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid references auth.users (id) on delete cascade default auth.uid(),
  version       integer not null default 1,
  code          text not null,
  parent_id     uuid references public.dish_taxonomy (id),
  name          text not null,
  tier_scope    text not null check (tier_scope in ('B', 'C', 'BC')),
  unit_label    text not null,               -- 代表値の単位（例: 1人前（普通）/ 手のひら1枚）
  rep_kcal      numeric,                     -- 代表値（1単位あたり）
  rep_protein_g numeric,
  rep_fat_g     numeric,
  rep_carb_g    numeric,
  rep_salt_g    numeric,                     -- 食塩相当量
  sort_order    integer not null default 0,
  created_at    timestamptz not null default now()
);
create unique index dish_taxonomy_code_uniq
  on public.dish_taxonomy (coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid), version, code);
create index on public.dish_taxonomy (parent_id);
comment on table public.dish_taxonomy is '区分B・Cのカテゴリ階層と代表値（版管理）';

-- ---------------------------------------------------------------------
-- products: 区分Aの商品マスタ
-- ---------------------------------------------------------------------
create table public.products (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade default auth.uid(),
  jan          text,                          -- JAN/EANコード（なければ null）
  name         text not null,
  brand        text,
  serving      text,                          -- 表示上の単位（例: 1個（50g）あたり）
  kcal         numeric,                       -- 以下は serving あたり
  protein_g    numeric,
  fat_g        numeric,
  carb_g       numeric,
  salt_eq_g    numeric,
  source       text not null default 'manual'
               check (source in ('label_ocr', 'external_db', 'manual')),
  verified     boolean not null default false, -- 人が確認したか
  raw          jsonb not null default '{}'::jsonb, -- 読み取り結果などの元データ
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create unique index products_user_jan_uniq on public.products (user_id, jan) where jan is not null;
create trigger products_touch before update on public.products
  for each row execute function public.touch_updated_at();
comment on table public.products is '区分Aの商品マスタ（栄養成分表示の値）';

-- ---------------------------------------------------------------------
-- venues / menus: 区分Bの店とメニュー
-- ---------------------------------------------------------------------
create table public.venues (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade default auth.uid(),
  name        text not null,
  note        text,
  created_at  timestamptz not null default now()
);
create index on public.venues (user_id);

create table public.menus (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade default auth.uid(),
  venue_id       uuid not null references public.venues (id) on delete cascade,
  name           text not null,
  category_id    uuid references public.dish_taxonomy (id),
  category_path  text,                       -- 例: 外食/ラーメン（表示・検索用）
  created_at     timestamptz not null default now()
);
create index on public.menus (venue_id);
create index on public.menus (category_id);

-- ---------------------------------------------------------------------
-- intake_events: 食事記録の本体
-- ---------------------------------------------------------------------
create table public.intake_events (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade default auth.uid(),
  eaten_at     timestamptz not null,          -- 食べた時刻
  recorded_at  timestamptz not null default now(), -- 記録した時刻
  tier         text not null check (tier in ('A', 'B', 'C')),
  product_id   uuid references public.products (id),  -- 区分A
  menu_id      uuid references public.menus (id),     -- 区分B
  quantity     numeric not null default 1 check (quantity > 0), -- 単位数（2個→2、半分→0.5、大盛り→1.3 など）
  raw          jsonb not null default '{}'::jsonb,   -- 区分B・Cの生データ（分かる項目だけ）
  note         text,
  photo_ref    text,
  check (tier <> 'A' or product_id is not null)
);
create index on public.intake_events (user_id, eaten_at desc);
create index on public.intake_events (product_id);
create index on public.intake_events (menu_id);
comment on table public.intake_events is '食事記録（時刻付きイベント）';

-- ---------------------------------------------------------------------
-- classifications: 分類の結果（分類し直しても履歴が残る）
-- ---------------------------------------------------------------------
create table public.classifications (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users (id) on delete cascade default auth.uid(),
  event_id          uuid not null references public.intake_events (id) on delete cascade,
  taxonomy_version  integer not null,
  category_id       uuid not null references public.dish_taxonomy (id),
  classifier        text not null check (classifier in ('rule', 'llm', 'manual')),
  confidence        numeric check (confidence between 0 and 1),
  created_at        timestamptz not null default now()
);
create index on public.classifications (event_id, created_at desc);
create index on public.classifications (category_id);

-- ---------------------------------------------------------------------
-- body_measurements: 体重・血圧・InBody
--   values の例
--     weight: {"weight_kg": 70.4}
--     bp    : {"readings": [{"sys": 128, "dia": 82, "pulse": 64}, {"sys": 124, "dia": 80, "pulse": 62}]}
--     inbody: 読み取れる項目をすべて
-- ---------------------------------------------------------------------
create table public.body_measurements (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade default auth.uid(),
  measured_at  timestamptz not null,
  recorded_at  timestamptz not null default now(),
  kind         text not null check (kind in ('weight', 'bp', 'inbody')),
  "values"     jsonb not null,
  device       text,
  context      text,                          -- 起床後・食後・運動後 など
  note         text
);
create index on public.body_measurements (user_id, kind, measured_at desc);

-- ---------------------------------------------------------------------
-- factor_estimates: 逆算した補正係数（解析バッチが書き込む）
-- ---------------------------------------------------------------------
create table public.factor_estimates (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users (id) on delete cascade default auth.uid(),
  run_at        timestamptz not null default now(),
  scope         text not null,                -- 'B_all' / 'C_all' / 'category' / 'tdee' など
  category_id   uuid references public.dish_taxonomy (id),
  estimate      numeric not null,
  ci_low        numeric,
  ci_high       numeric,
  period_start  timestamptz,
  period_end    timestamptz,
  model         text,
  details       jsonb not null default '{}'::jsonb
);
create index on public.factor_estimates (user_id, scope, run_at desc);

-- ---------------------------------------------------------------------
-- activity_events: 歩数・活動量・運動（種別ごとの中身は JSON）
-- ---------------------------------------------------------------------
create table public.activity_events (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade default auth.uid(),
  started_at   timestamptz not null,
  ended_at     timestamptz,
  kind         text not null,                 -- 'steps' / 'activity' / 'workout' など
  "values"     jsonb not null default '{}'::jsonb,
  source       text,
  recorded_at  timestamptz not null default now()
);
create index on public.activity_events (user_id, started_at desc);

-- =====================================================================
-- RLS（行レベルセキュリティ）
--   ログインしたユーザーは自分の行だけ読み書きできる。
--   未ログイン（anon）は何もできない。
--   解析バッチは secret キーで接続するので RLS の対象外。
-- =====================================================================
do $$
declare
  t text;
begin
  foreach t in array array[
    'products', 'venues', 'menus', 'intake_events', 'classifications',
    'body_measurements', 'factor_estimates', 'activity_events'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format(
      'create policy "own rows" on public.%I for all to authenticated '
      'using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', t);
  end loop;
end
$$;

-- 共通カテゴリ（user_id が null）は読み取りのみ、自分で足したカテゴリは読み書き可
alter table public.dish_taxonomy enable row level security;
revoke all on public.dish_taxonomy from anon;
create policy "read shared or own" on public.dish_taxonomy for select to authenticated
  using (user_id is null or user_id = (select auth.uid()));
create policy "write own" on public.dish_taxonomy for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "update own" on public.dish_taxonomy for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "delete own" on public.dish_taxonomy for delete to authenticated
  using (user_id = (select auth.uid()));

-- =====================================================================
-- ビュー（連携先はテーブルではなくビューを使う）
--   security_invoker = true なので、呼び出した人の RLS がそのまま効く
-- =====================================================================

-- 食事1件ごとの栄養値（区分Aは確定値、B・Cは代表値×量。補正係数はまだ掛けない）
create view public.v_intake_nutrients
with (security_invoker = true) as
select
  e.id,
  e.user_id,
  e.eaten_at,
  public.local_day(e.eaten_at) as local_day,
  e.tier,
  e.quantity,
  e.note,
  coalesce(p.name, m.name || coalesce('（' || v.name || '）', ''), e.raw ->> 'dish',
           coalesce(tp.name || '・', '') || t.name) as label,
  t.id   as category_id,
  t.name as category_name,
  (e.tier <> 'A') as is_estimate,
  case when e.tier = 'A' then p.kcal      else t.rep_kcal      end * e.quantity as kcal,
  case when e.tier = 'A' then p.protein_g else t.rep_protein_g end * e.quantity as protein_g,
  case when e.tier = 'A' then p.fat_g     else t.rep_fat_g     end * e.quantity as fat_g,
  case when e.tier = 'A' then p.carb_g    else t.rep_carb_g    end * e.quantity as carb_g,
  case when e.tier = 'A' then p.salt_eq_g else t.rep_salt_g    end * e.quantity as salt_eq_g,
  e.raw
from public.intake_events e
left join public.products p on p.id = e.product_id
left join public.menus m    on m.id = e.menu_id
left join public.venues v   on v.id = m.venue_id
left join lateral (
  select c.category_id
  from public.classifications c
  where c.event_id = e.id
  order by c.created_at desc
  limit 1
) c on true
left join public.dish_taxonomy t  on t.id = coalesce(c.category_id, m.category_id)
left join public.dish_taxonomy tp on tp.id = t.parent_id and tp.parent_id is not null;

-- 1日ごとの摂取量（区分別の内訳つき）
create view public.v_daily_intake
with (security_invoker = true) as
select
  user_id,
  local_day,
  count(*)                                         as events,
  sum(kcal)                                        as kcal,
  sum(protein_g)                                   as protein_g,
  sum(fat_g)                                       as fat_g,
  sum(carb_g)                                      as carb_g,
  sum(salt_eq_g)                                   as salt_eq_g,
  sum(kcal) filter (where tier = 'A')              as kcal_a,
  sum(kcal) filter (where tier = 'B')              as kcal_b,
  sum(kcal) filter (where tier = 'C')              as kcal_c,
  sum(salt_eq_g) filter (where tier = 'A')         as salt_eq_g_a,
  sum(salt_eq_g) filter (where tier in ('B', 'C')) as salt_eq_g_bc
from public.v_intake_nutrients
group by user_id, local_day;

-- 1日ごとの体重・血圧（血圧は1回の測定の2回分を平均してから、その日の平均を出す）
create view public.v_daily_body
with (security_invoker = true) as
with bp as (
  select
    b.user_id,
    public.local_day(b.measured_at) as local_day,
    b.measured_at,
    (select avg((r ->> 'sys')::numeric)   from jsonb_array_elements(b."values" -> 'readings') r) as sys,
    (select avg((r ->> 'dia')::numeric)   from jsonb_array_elements(b."values" -> 'readings') r) as dia,
    (select avg((r ->> 'pulse')::numeric) from jsonb_array_elements(b."values" -> 'readings') r) as pulse
  from public.body_measurements b
  where b.kind = 'bp'
),
w as (
  select
    b.user_id,
    public.local_day(b.measured_at) as local_day,
    b.measured_at,
    (b."values" ->> 'weight_kg')::numeric as weight_kg
  from public.body_measurements b
  where b.kind = 'weight'
),
days as (
  select user_id, local_day from w
  union
  select user_id, local_day from bp
)
select
  d.user_id,
  d.local_day,
  (select w.weight_kg from w where w.user_id = d.user_id and w.local_day = d.local_day
    order by w.measured_at limit 1)                                          as weight_kg_first,
  (select avg(w.weight_kg) from w where w.user_id = d.user_id and w.local_day = d.local_day) as weight_kg_avg,
  (select avg(bp.sys) from bp where bp.user_id = d.user_id and bp.local_day = d.local_day)  as bp_sys_avg,
  (select avg(bp.dia) from bp where bp.user_id = d.user_id and bp.local_day = d.local_day)  as bp_dia_avg,
  (select avg(bp.pulse) from bp where bp.user_id = d.user_id and bp.local_day = d.local_day) as pulse_avg,
  (select count(*) from bp where bp.user_id = d.user_id and bp.local_day = d.local_day)     as bp_sessions
from days d;

revoke all on public.v_intake_nutrients, public.v_daily_intake, public.v_daily_body from anon;
