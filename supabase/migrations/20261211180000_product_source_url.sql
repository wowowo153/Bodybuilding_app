-- =====================================================================
-- JAN 検索の AI 補完
--   外部DBに無い商品は、AI が JAN コードで Web（メーカー公式・小売の商品ページ）を調べて栄養成分を読み取る。
--   画面で確認・修正してから市販品（区分A）として登録する。
--   * products.source に 'web_jan'（AI が JAN で Web を調べて読み取った値）を追加
--   * products.source_url（栄養成分の出典ページ）を追加。既存の web_official は raw から移す
-- =====================================================================

alter table public.products drop constraint products_source_check;
alter table public.products add constraint products_source_check
  check (source in ('label_ocr', 'external_db', 'web_official', 'web_jan', 'manual'));
comment on column public.products.source is
  'label_ocr=ラベル写真の読み取り / external_db=外部DB / web_official=AIが公式の栄養成分を調べた値 / web_jan=AIがJANでWebを調べた値 / manual=手入力';

alter table public.products add column source_url text
  check (source_url is null or source_url ~ '^https?://');
comment on column public.products.source_url is '栄養成分の出典ページのURL（AIが調べた値など）';

update public.products
   set source_url = raw #>> '{sources,0,uri}'
 where source_url is null
   and source = 'web_official'
   and raw #>> '{sources,0,uri}' ~ '^https?://';
