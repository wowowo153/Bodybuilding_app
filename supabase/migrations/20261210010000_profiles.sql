-- =====================================================================
-- プロフィール：目標の栄養量を計算するための本人情報（1人1行）
--
--   体重は body_measurements の最新値を使う。まだ記録がないときだけ
--   weight_kg（手入力の仮の値）を使う。
--   目標値そのものは保存せず、画面で毎回計算する（式を直したら全期間に効くように）。
-- =====================================================================

create table public.profiles (
  user_id        uuid primary key references auth.users (id) on delete cascade default auth.uid(),
  sex            text not null check (sex in ('male', 'female')),
  birth_date     date not null,
  height_cm      numeric not null check (height_cm between 100 and 250),
  weight_kg      numeric check (weight_kg between 20 and 300),   -- 体重の記録がないときの仮の値
  activity_level text not null default 'normal'
                 check (activity_level in ('low', 'normal', 'high')),
  goal           text not null default 'maintain'
                 check (goal in ('lose', 'maintain', 'gain')),
  pfc_mode       text not null default 'standard'
                 check (pfc_mode in ('standard', 'bodymake')),
  salt_mode      text not null default 'standard'
                 check (salt_mode in ('standard', 'bp')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create trigger profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();

comment on table public.profiles is '目標栄養量の計算に使う本人情報（1人1行）';
comment on column public.profiles.activity_level is '身体活動レベル low=低い / normal=ふつう / high=高い（食事摂取基準2025年版）';
comment on column public.profiles.goal is 'lose=減量（-15%） / maintain=維持 / gain=増量（+10%）';
comment on column public.profiles.pfc_mode is 'standard=食事摂取基準の目標量 / bodymake=たんぱく質を体重×1.6〜2.2g';
comment on column public.profiles.salt_mode is 'standard=食事摂取基準の目標量 / bp=高血圧の重症化予防（6g未満）';

alter table public.profiles enable row level security;
revoke all on public.profiles from anon;
create policy "own rows" on public.profiles for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
