-- Run AFTER chat.sql. Adds: reports you can act on, synced private block lists, moderators.
create table public.admins (user_id uuid primary key references auth.users(id) on delete cascade);
alter table public.admins enable row level security;
create policy "admin sees self" on public.admins for select to authenticated using (user_id = auth.uid());
create function public.is_admin() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins where user_id = auth.uid()) $$;

create table public.reports (
  id bigint generated always as identity primary key,
  reporter_id uuid references public.profiles(id) on delete set null,
  target text not null check (char_length(target) < 200),
  reason text not null default 'Abuse/Spam' check (char_length(reason) < 200),
  status text not null default 'open',
  created_at timestamptz not null default now()
);
alter table public.reports enable row level security;
create policy "send report" on public.reports for insert to authenticated with check (reporter_id = auth.uid());
-- no select policy on purpose: only moderators read reports, through admin_reports()

create table public.blocks (
  user_id uuid not null references auth.users(id) on delete cascade,
  blocked text not null,
  primary key (user_id, blocked)
);
alter table public.blocks enable row level security;
create policy "own blocks" on public.blocks for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

create function public.admin_reports() returns table (id bigint, target text, reason text, reporter text, author text, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  return query
    select r.id, r.target, r.reason, rp.username,
           coalesce(ap.username, case when r.target like 'Hive @%' then substr(r.target, 7) end), r.created_at
    from public.reports r
    left join public.profiles rp on rp.id = r.reporter_id
    left join public.posts po on r.target ~ '^(Drop|Loop) ' and po.id = split_part(r.target, ' ', 2)
    left join public.profiles ap on ap.id = po.author_id
    where r.status = 'open' order by r.created_at desc limit 100;
end $$;

create function public.admin_resolve(rid bigint, act text) returns void language plpgsql security definer set search_path = public, auth as $$
declare t text; aid uuid;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  select target into t from public.reports where id = rid;
  if t is null then return; end if;
  if act = 'remove' and t ~ '^(Drop|Loop) ' then
    delete from public.posts where id = split_part(t, ' ', 2);
  elsif act = 'ban' then
    select coalesce(
      (select po.author_id from public.posts po where t ~ '^(Drop|Loop) ' and po.id = split_part(t, ' ', 2)),
      (select pr.id from public.profiles pr where t like 'Hive @%' and pr.username_lc = lower(substr(t, 7)))) into aid;
    if aid is not null and aid <> auth.uid() then delete from auth.users where id = aid; end if;
  end if;
  update public.reports set status = case act when 'dismiss' then 'dismissed' else 'actioned' end where id = rid;
end $$;
revoke all on function public.admin_reports(), public.admin_resolve(bigint, text) from public;
grant execute on function public.admin_reports(), public.admin_resolve(bigint, text) to authenticated;
