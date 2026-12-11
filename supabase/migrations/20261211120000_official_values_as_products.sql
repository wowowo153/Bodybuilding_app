-- =====================================================================
-- 公式の栄養成分（チェーン店のメニュー・市販品）は市販品（区分A）として扱う
--
--   文章で記録したとき、AIが公式サイトなどで調べた値は「確定値」なので、
--   料理クラス（推定値・補正係数の対象）ではなく商品マスタ（products）に登録する。
--   * products.source に 'web_official'（AIが公式の栄養成分を調べた値）を追加
--   * すでに料理クラスとして保存されたものを市販品に移す関数 dish_class_to_product() を追加
-- =====================================================================

alter table public.products drop constraint products_source_check;
alter table public.products add constraint products_source_check
  check (source in ('label_ocr', 'external_db', 'web_official', 'manual'));
comment on column public.products.source is
  'label_ocr=ラベル写真の読み取り / external_db=外部DB / web_official=AIが公式の栄養成分を調べた値 / manual=手入力';

-- 料理クラスを市販品（区分A）に移す
--   クラスの値で商品を作り、そのクラスの記録をすべて区分Aに付け替えてから、クラスを削除する。
--   unit_label は「1個」「1本（200ml）」なら 1 と「個」「本（200ml）」に分ける（読めなければ 1 と unit_label）。
--   security invoker なので RLS がそのまま効く。分離先（子クラス）がある場合は親の参照が外れる。
create or replace function public.dish_class_to_product(p_class uuid)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  c   public.dish_classes;
  m   text[];
  pid uuid;
begin
  select * into c from public.dish_classes where id = p_class;
  if c.id is null then
    raise exception '料理クラスが見つかりません';
  end if;
  m := regexp_match(btrim(translate(c.unit_label, '０１２３４５６７８９．', '0123456789.')),
                    '^([0-9]+(?:\.[0-9]+)?)\s*(.+)$');

  insert into public.products
    (name, brand, serving_amount, serving_unit, serving,
     kcal, protein_g, fat_g, carb_g, salt_eq_g, source, verified, raw)
  values
    (c.name, c.venue,
     coalesce(m[1]::numeric, 1), coalesce(m[2], c.unit_label), c.unit_label || '当たり',
     c.kcal, c.protein_g, c.fat_g, c.carb_g, c.salt_eq_g,
     case when c.estimate_source = 'official' then 'web_official' else 'manual' end,
     true,
     jsonb_build_object('from_dish_class', c.id, 'dish_class', to_jsonb(c)))
  returning id into pid;

  update public.intake_events e
  set tier = 'A',
      product_id = pid,
      dish_class_id = null,
      raw = e.raw || jsonb_build_object('moved_from_dish_class', c.id)
  where e.dish_class_id = c.id;

  delete from public.classifications cl
  using public.intake_events e
  where cl.event_id = e.id and e.product_id = pid;

  delete from public.dish_classes where id = c.id;
  return pid;
end
$$;
revoke all on function public.dish_class_to_product(uuid) from public, anon;
grant execute on function public.dish_class_to_product(uuid) to authenticated;
comment on function public.dish_class_to_product(uuid) is
  '料理クラスを市販品（区分A）の商品に移し、記録も付け替える。新しい商品の id を返す';
