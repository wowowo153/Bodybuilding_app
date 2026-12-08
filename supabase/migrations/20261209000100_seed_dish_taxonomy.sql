-- =====================================================================
-- 区分B・Cの初期カテゴリ（版1・全員共通）
--
-- 代表値は一般的な料理の目安を「多めの側」に寄せた初期値です。
-- 実態とのずれは、後で体重の推移から逆算する補正係数で埋めます。
-- 値を直すときは、この行を書き換えず、新しい版（version=2）を足します。
-- =====================================================================

insert into public.dish_taxonomy
  (user_id, version, code, parent_id, name, tier_scope, unit_label, sort_order)
values
  (null, 1, 'B',        null, '外食',   'B', '1人前', 0),
  (null, 1, 'C',        null, '家庭食', 'C', '1品',   0),
  (null, 1, 'C.staple', null, '主食',   'C', '1品',   10),
  (null, 1, 'C.main',   null, '主菜',   'C', '1品',   20),
  (null, 1, 'C.side',   null, '副菜',   'C', '1品',   30),
  (null, 1, 'C.soup',   null, '汁物',   'C', '1品',   40);

-- 親子関係（主食・主菜・副菜・汁物の親は「家庭食」）
update public.dish_taxonomy c
set parent_id = p.id
from public.dish_taxonomy p
where p.user_id is null and p.version = 1 and p.code = 'C'
  and c.user_id is null and c.version = 1 and c.code in ('C.staple', 'C.main', 'C.side', 'C.soup');

with leaf (code, parent_code, name, tier_scope, unit_label, kcal, p, f, c, salt, sort_order) as (
  values
    -- 区分B：外食（1人前・普通盛りあたり）
    ('B.ramen_light',  'B', 'ラーメン（醤油・塩）',       'B', '1人前（普通）', 550, 22, 15,  75, 6.0, 10),
    ('B.ramen_rich',   'B', 'ラーメン（豚骨・味噌・家系）', 'B', '1人前（普通）', 800, 30, 35,  85, 7.5, 11),
    ('B.tsukemen',     'B', 'つけ麺',                     'B', '1人前（普通）', 750, 30, 18, 110, 6.5, 12),
    ('B.soba_udon',    'B', 'そば・うどん',               'B', '1人前（普通）', 450, 15,  5,  80, 5.5, 13),
    ('B.teishoku_lite','B', '定食（焼き魚・煮物）',       'B', '1人前（普通）', 700, 35, 20,  90, 4.5, 20),
    ('B.teishoku_fry', 'B', '定食（揚げ物・炒め物）',     'B', '1人前（普通）',1000, 35, 45, 110, 5.0, 21),
    ('B.donburi',      'B', '丼もの',                     'B', '1人前（普通）', 850, 30, 25, 120, 4.0, 30),
    ('B.curry',        'B', 'カレー',                     'B', '1人前（普通）', 850, 22, 30, 120, 3.5, 31),
    ('B.pasta',        'B', 'パスタ',                     'B', '1人前（普通）', 750, 25, 28,  95, 3.5, 32),
    ('B.chinese',      'B', '中華（炒飯・麻婆など）',     'B', '1人前（普通）', 900, 28, 38, 100, 5.0, 33),
    ('B.sushi',        'B', '寿司',                       'B', '1人前（普通）', 600, 30, 10,  95, 3.5, 34),
    ('B.other',        'B', 'その他の外食',               'B', '1人前（普通）', 800, 25, 30, 100, 4.5, 99),
    -- 区分C：主食
    ('C.staple.rice',  'C.staple', 'ごはん',     'C', '握りこぶし1個（約150g）', 250,  4, 0.5, 55, 0.0, 10),
    ('C.staple.bread', 'C.staple', 'パン',       'C', '手のひら1枚（食パン1枚）', 170,  5, 4,   28, 0.8, 11),
    ('C.staple.noodle','C.staple', '麺',         'C', '1玉',                    400, 12, 4,   75, 3.0, 12),
    -- 区分C：主菜（手のひら1枚 ≒ 肉・魚100g）
    ('C.main.grill',   'C.main', '焼く・炒める',   'C', '手のひら1枚', 260, 18, 18,  6, 1.5, 10),
    ('C.main.fry',     'C.main', '揚げる',         'C', '手のひら1枚', 350, 17, 24, 15, 1.2, 11),
    ('C.main.simmer',  'C.main', '煮る',           'C', '手のひら1枚', 220, 17, 12, 10, 2.0, 12),
    ('C.main.raw',     'C.main', '生・刺身',       'C', '手のひら1枚', 130, 20,  4,  1, 0.6, 13),
    ('C.main.steam',   'C.main', '蒸す・ゆでる',   'C', '手のひら1枚', 180, 18, 10,  2, 0.8, 14),
    ('C.main.egg_soy', 'C.main', '卵・大豆料理',   'C', '手のひら1枚', 160, 12, 10,  4, 0.8, 15),
    -- 区分C：副菜（小鉢1つ）
    ('C.side.aemono',  'C.side', '和え物・おひたし', 'C', '小鉢1つ',  50, 2,   1,  6, 0.8, 10),
    ('C.side.salad',   'C.side', 'サラダ',           'C', '小鉢1つ',  90, 1.5, 7,  5, 0.6, 11),
    ('C.side.cooked',  'C.side', '炒め物・煮物',     'C', '小鉢1つ', 120, 3,   6, 12, 1.2, 12),
    -- 区分C：汁物（お椀1杯）
    ('C.soup.miso',    'C.soup', '味噌汁',         'C', 'お椀1杯',  50, 3, 2, 5, 1.8, 10),
    ('C.soup.other',   'C.soup', 'スープ（洋・中）', 'C', 'お椀1杯',  80, 3, 4, 8, 1.5, 11),
    -- 区分C：その他
    ('C.other',        'C', 'その他（家）',     'C', '1品',     300, 10, 12, 35, 1.5, 90)
)
insert into public.dish_taxonomy
  (user_id, version, code, parent_id, name, tier_scope, unit_label,
   rep_kcal, rep_protein_g, rep_fat_g, rep_carb_g, rep_salt_g, sort_order)
select
  null, 1, l.code, p.id, l.name, l.tier_scope, l.unit_label,
  l.kcal, l.p, l.f, l.c, l.salt, l.sort_order
from leaf l
join public.dish_taxonomy p
  on p.user_id is null and p.version = 1 and p.code = l.parent_code;
