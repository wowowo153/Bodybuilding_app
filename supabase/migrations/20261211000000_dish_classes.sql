-- =====================================================================
-- 料理クラス：文章で記録した食事（家庭料理・外食）を「1人前の推定値」で持つ
--
-- 考え方
--   * 「家でカレーライスを食べた」のような記録は、料理クラス（dish_classes）の
--     1人前の推定値 × 何人前食べたか（intake_events.quantity）で栄養を計算する。
--   * クラスの値（AIや公式の栄養成分）は「1人前の基準値」。実際に食べている量との
--     ずれは補正係数（factor_estimates の scope = 'dish_class'）で後から埋める。
--     補正係数 = 実際の値 ÷ 基準値（1.2 なら、あなたの1人前は基準より2割多い）。
--   * クラスは後から分離できる（例：「カレーライス」→「カレーライス（大盛り）」）。
--     分離したクラスは parent_id で元のクラスを指し、自分の補正係数がまだないうちは
--     親の補正係数を引き継ぐ（v_dish_class_factor）。
--   * 逆算に使う「1日ごとのクラス別の摂取量」は v_daily_class_intake で取り出せる。
-- =====================================================================

create table public.dish_classes (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade default auth.uid(),
  name             text not null,                    -- 例: カレーライス / チーズバーガー
  aliases          text[] not null default '{}',     -- 表記ゆれ（AIの照合に使う）
  kind             text not null default 'home'
                   check (kind in ('home', 'chain', 'restaurant', 'packaged', 'other')),
  tier             text not null default 'C' check (tier in ('B', 'C')),
  venue            text,                             -- 店名（チェーン店・外食のとき）
  parent_id        uuid references public.dish_classes (id) on delete set null, -- 分離元
  category_id      uuid references public.dish_taxonomy (id),  -- 主菜・揚げる などの分類（係数の階層に使う）
  unit_label       text not null default '1人前',    -- 基準値の単位
  kcal             numeric check (kcal >= 0),        -- 以下は unit_label あたりの基準値
  protein_g        numeric check (protein_g >= 0),
  fat_g            numeric check (fat_g >= 0),
  carb_g           numeric check (carb_g >= 0),
  salt_eq_g        numeric check (salt_eq_g >= 0),
  estimate_source  text not null default 'ai'
                   check (estimate_source in ('official', 'ai', 'manual')),
  archived         boolean not null default false,   -- 一覧やAIの照合に出さない
  raw              jsonb not null default '{}'::jsonb, -- AIの解析結果・出典URLなど
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index on public.dish_classes (user_id, updated_at desc);
create index on public.dish_classes (parent_id);
create trigger dish_classes_touch before update on public.dish_classes
  for each row execute function public.touch_updated_at();
comment on table public.dish_classes is
  '料理クラス（家庭料理・外食）。1人前の基準値を持ち、補正係数は factor_estimates に別で持つ';
comment on column public.dish_classes.parent_id is '分離元のクラス。自分の補正係数がないあいだは親の係数を使う';
comment on column public.dish_classes.estimate_source is
  'official=チェーン店などの公式栄養成分 / ai=AIの推定 / manual=人が直した';

alter table public.dish_classes enable row level security;
revoke all on public.dish_classes from anon;
create policy "own rows" on public.dish_classes for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- 記録からクラスを指す
alter table public.intake_events
  add column dish_class_id uuid references public.dish_classes (id);
create index on public.intake_events (dish_class_id);
comment on column public.intake_events.dish_class_id is
  '料理クラス（文章で記録した家庭料理・外食）。quantity は unit_label の何倍か（何人前か）';

-- 補正係数をクラス単位でも持てるようにする（scope = 'dish_class'）
alter table public.factor_estimates
  add column dish_class_id uuid references public.dish_classes (id) on delete cascade;
create index on public.factor_estimates (dish_class_id, run_at desc);
comment on column public.factor_estimates.dish_class_id is
  'scope = dish_class のときの対象クラス。estimate = 実際の値 ÷ クラスの基準値';

-- 分類の付け手に AI（文章の解析）がある。既存の 'llm' を使う。

-- =====================================================================
-- クラスの分離：選んだ記録を新しい子クラスに移す
--   値は元のクラスをそのまま写す（後で直せる）。移した記録の raw.class_moves に履歴を残す。
--   security invoker なので RLS がそのまま効く（他人のクラスは触れない）。
-- =====================================================================
create or replace function public.split_dish_class(p_source uuid, p_name text, p_event_ids uuid[])
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  new_id uuid;
begin
  if coalesce(btrim(p_name), '') = '' then
    raise exception '新しいクラスの名前を入れてください';
  end if;
  insert into public.dish_classes
    (name, kind, tier, venue, parent_id, category_id, unit_label,
     kcal, protein_g, fat_g, carb_g, salt_eq_g, estimate_source, raw)
  select btrim(p_name), kind, tier, venue, id, category_id, unit_label,
         kcal, protein_g, fat_g, carb_g, salt_eq_g, estimate_source,
         jsonb_build_object('split_from', id, 'split_at', now())
  from public.dish_classes
  where id = p_source
  returning id into new_id;
  if new_id is null then
    raise exception '分離元のクラスが見つかりません';
  end if;

  update public.intake_events e
  set dish_class_id = new_id,
      raw = e.raw || jsonb_build_object(
        'class_moves',
        coalesce(e.raw -> 'class_moves', '[]'::jsonb)
          || jsonb_build_array(jsonb_build_object('from', p_source, 'to', new_id, 'at', now())))
  where e.dish_class_id = p_source
    and e.id = any (coalesce(p_event_ids, '{}'));
  return new_id;
end
$$;
revoke all on function public.split_dish_class(uuid, text, uuid[]) from public, anon;
grant execute on function public.split_dish_class(uuid, text, uuid[]) to authenticated;
comment on function public.split_dish_class(uuid, text, uuid[]) is
  '料理クラスを分離する。選んだ記録を新しい子クラスに移し、新しいクラスの id を返す';

-- =====================================================================
-- ビュー
-- =====================================================================

-- 食事1件ごとの栄養値：料理クラスの記録は「クラスの基準値 × 何人前」
--   （列は末尾に追加。既存の列の意味は変えない。補正係数はまだ掛けない）
create or replace view public.v_intake_nutrients
with (security_invoker = true) as
select
  e.id,
  e.user_id,
  e.eaten_at,
  public.local_day(e.eaten_at) as local_day,
  e.tier,
  e.quantity,
  e.note,
  coalesce(p.name, dc.name || coalesce('（' || dc.venue || '）', ''),
           m.name || coalesce('（' || v.name || '）', ''), e.raw ->> 'dish',
           coalesce(tp.name || '・', '') || t.name) as label,
  t.id   as category_id,
  t.name as category_name,
  (e.tier <> 'A') as is_estimate,
  case when e.tier = 'A' then p.kcal      when dc.id is not null then dc.kcal      else t.rep_kcal      end * e.quantity as kcal,
  case when e.tier = 'A' then p.protein_g when dc.id is not null then dc.protein_g else t.rep_protein_g end * e.quantity as protein_g,
  case when e.tier = 'A' then p.fat_g     when dc.id is not null then dc.fat_g     else t.rep_fat_g     end * e.quantity as fat_g,
  case when e.tier = 'A' then p.carb_g    when dc.id is not null then dc.carb_g    else t.rep_carb_g    end * e.quantity as carb_g,
  case when e.tier = 'A' then p.salt_eq_g when dc.id is not null then dc.salt_eq_g else t.rep_salt_g    end * e.quantity as salt_eq_g,
  e.raw,
  dc.id   as dish_class_id,
  dc.name as dish_class_name,
  case when e.tier = 'A' then 'product'
       when dc.id is not null then dc.estimate_source
       else 'taxonomy' end as value_source  -- product / official / ai / manual / taxonomy
from public.intake_events e
left join public.products p      on p.id = e.product_id
left join public.dish_classes dc on dc.id = e.dish_class_id
left join public.menus m         on m.id = e.menu_id
left join public.venues v        on v.id = m.venue_id
left join lateral (
  select c.category_id
  from public.classifications c
  where c.event_id = e.id
  order by c.created_at desc
  limit 1
) c on true
left join public.dish_taxonomy t  on t.id = coalesce(c.category_id, m.category_id, dc.category_id)
left join public.dish_taxonomy tp on tp.id = t.parent_id and tp.parent_id is not null;

-- クラスごとの補正係数（最新の推定）。なければ 親クラス → 分類 → B全体/C全体 → 1 の順に引き継ぐ
create or replace view public.v_dish_class_factor
with (security_invoker = true) as
with recursive chain as (
  -- depth 0 = 自分、1 = 親、2 = 祖父母 …
  select dc.id as class_id, dc.id as ancestor_id, dc.parent_id, 0 as depth
  from public.dish_classes dc
  union all
  select ch.class_id, p.id, p.parent_id, ch.depth + 1
  from chain ch
  join public.dish_classes p on p.id = ch.parent_id
  where ch.depth < 10
),
latest as (
  select distinct on (f.dish_class_id) f.dish_class_id, f.estimate, f.ci_low, f.ci_high, f.run_at
  from public.factor_estimates f
  where f.scope = 'dish_class' and f.dish_class_id is not null
  order by f.dish_class_id, f.run_at desc
),
own_or_ancestor as (
  select distinct on (ch.class_id) ch.class_id, ch.ancestor_id, ch.depth, l.estimate, l.ci_low, l.ci_high, l.run_at
  from chain ch
  join latest l on l.dish_class_id = ch.ancestor_id
  order by ch.class_id, ch.depth
)
select
  dc.id as dish_class_id,
  dc.user_id,
  dc.name,
  dc.parent_id,
  coalesce(o.estimate, cat.estimate, tierf.estimate, 1) as factor,
  coalesce(o.ci_low,  cat.ci_low,  tierf.ci_low)  as ci_low,
  coalesce(o.ci_high, cat.ci_high, tierf.ci_high) as ci_high,
  case when o.depth = 0 then 'own'
       when o.depth > 0 then 'parent'
       when cat.estimate is not null then 'category'
       when tierf.estimate is not null then 'tier'
       else 'none' end as factor_source,
  coalesce(o.run_at, cat.run_at, tierf.run_at) as estimated_at
from public.dish_classes dc
left join own_or_ancestor o on o.class_id = dc.id
left join lateral (
  select f.estimate, f.ci_low, f.ci_high, f.run_at
  from public.factor_estimates f
  where f.user_id = dc.user_id and f.scope = 'category' and f.category_id = dc.category_id
  order by f.run_at desc limit 1
) cat on true
left join lateral (
  select f.estimate, f.ci_low, f.ci_high, f.run_at
  from public.factor_estimates f
  where f.user_id = dc.user_id and f.scope = dc.tier || '_all'
  order by f.run_at desc limit 1
) tierf on true;

-- 逆算用：1日ごと・クラスごとの「何人前食べたか」と基準値の合計
--   解析バッチはこれを説明変数にして、クラスごとの補正係数を推定する
create or replace view public.v_daily_class_intake
with (security_invoker = true) as
select
  n.user_id,
  n.local_day,
  n.dish_class_id,
  dc.name,
  dc.parent_id,
  dc.category_id,
  dc.tier,
  dc.kind,
  count(*)         as events,
  sum(n.quantity)  as servings,
  sum(n.kcal)      as kcal_base,
  sum(n.protein_g) as protein_g_base,
  sum(n.fat_g)     as fat_g_base,
  sum(n.carb_g)    as carb_g_base,
  sum(n.salt_eq_g) as salt_eq_g_base
from public.v_intake_nutrients n
join public.dish_classes dc on dc.id = n.dish_class_id
group by n.user_id, n.local_day, n.dish_class_id, dc.name, dc.parent_id, dc.category_id, dc.tier, dc.kind;

revoke all on public.v_dish_class_factor, public.v_daily_class_intake from anon;
