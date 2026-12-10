-- =====================================================================
-- 商品マスタ：「何あたりの値か」を数値と単位に分ける
--
--   これまで serving は「1個（50g）当たり」のような文字列だけだった。
--   serving_amount（数値）と serving_unit（単位）に分けて持ち、
--   記録時は「この単位の何倍食べたか」を intake_events.quantity に入れる
--   （例：100g当たりの表示で 150g 食べた → quantity = 1.5）。
--   serving 列は表示・互換のために残す（画面が数値＋単位から作って入れる）。
-- =====================================================================

alter table public.products
  add column serving_amount numeric check (serving_amount > 0),
  add column serving_unit   text;

comment on column public.products.serving_amount is '栄養値が何あたりか（数値）。例: 100';
comment on column public.products.serving_unit   is '栄養値が何あたりか（単位）。例: g / ml / 個 / 本 / 袋';

-- 既存データを文字列から分解する（読めないものは null のまま。画面で直せる）
--   「1個（50g）当たり」→ 1 / 個（50g） … 先頭の数値と、その後ろを単位とする
--   「100g当たり」→ 100 / g
update public.products p
set serving_amount = m.amount,
    serving_unit   = nullif(m.unit, '')
from (
  select id,
         (regexp_match(btrim(translate(serving, '０１２３４５６７８９．', '0123456789.')),
                       '^([0-9]+(?:\.[0-9]+)?)\s*(.*?)\s*(?:当たり|あたり|当り)?$'))[1]::numeric as amount,
         (regexp_match(btrim(translate(serving, '０１２３４５６７８９．', '0123456789.')),
                       '^([0-9]+(?:\.[0-9]+)?)\s*(.*?)\s*(?:当たり|あたり|当り)?$'))[2] as unit
  from public.products
  where serving is not null
) m
where p.id = m.id and m.amount > 0;
