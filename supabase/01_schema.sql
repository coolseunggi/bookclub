-- 독서모임 둥둥 서재: 데이터 + 알림 구독 저장소

-- 1) 사이트 데이터 (책·멤버·글·댓글·출석·설정·꾸미기·공지)
create table if not exists public.bc_docs (
  col text not null,
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (col, id)
);
alter table public.bc_docs enable row level security;
drop policy if exists "bc_read" on public.bc_docs;
drop policy if exists "bc_insert" on public.bc_docs;
drop policy if exists "bc_update" on public.bc_docs;
drop policy if exists "bc_delete" on public.bc_docs;
create policy "bc_read" on public.bc_docs for select to anon using (true);
create policy "bc_insert" on public.bc_docs for insert to anon with check (true);
create policy "bc_update" on public.bc_docs for update to anon using (true) with check (true);
create policy "bc_delete" on public.bc_docs for delete to anon using (true);
grant select, insert, update, delete on public.bc_docs to anon;

-- 2) 알림용 비공개 저장소 (API로는 안 보이는 private 스키마)
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table if not exists private.bc_push (
  endpoint text primary key,
  member text not null default '',
  sub jsonb not null,
  prefs jsonb not null default '{}'::jsonb,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);
create table if not exists private.bc_sent (
  key text primary key,
  at timestamptz not null default now()
);
create table if not exists private.bc_secret (
  k text primary key,
  v text not null
);

-- 3) 브라우저가 알림 구독을 저장하는 유일한 통로
create or replace function public.bc_subscribe(
  p_endpoint text, p_member text, p_sub jsonb, p_prefs jsonb, p_active boolean
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_endpoint is null or length(p_endpoint) > 1000 or p_endpoint !~ '^https://' then
    raise exception 'bad endpoint';
  end if;
  if p_sub is null or jsonb_typeof(p_sub) <> 'object' or length(p_sub::text) > 4000 then
    raise exception 'bad subscription';
  end if;
  insert into private.bc_push (endpoint, member, sub, prefs, active, updated_at)
  values (p_endpoint, left(coalesce(p_member, ''), 64), p_sub,
          coalesce(p_prefs, '{}'::jsonb), coalesce(p_active, true), now())
  on conflict (endpoint) do update
    set member = excluded.member, sub = excluded.sub, prefs = excluded.prefs,
        active = excluded.active, updated_at = now();
end;
$$;
revoke all on function public.bc_subscribe(text, text, jsonb, jsonb, boolean) from public;
grant execute on function public.bc_subscribe(text, text, jsonb, jsonb, boolean) to anon;
