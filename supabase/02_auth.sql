-- 둥둥 서재 로그인: 멤버별 PIN, 서버가 모든 쓰기 권한을 확인

create table if not exists private.bc_auth (
  member text primary key,
  pin_hash text,
  role text not null default 'member' check (role in ('member', 'manager')),
  fails int not null default 0,
  locked_until timestamptz
);
create table if not exists private.bc_session (
  token_hash text primary key,
  member text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '180 days'
);

create or replace function private.bc_hash(p text) returns text
language sql immutable set search_path = '' as $$
  select encode(extensions.digest(p, 'sha256'), 'hex')
$$;

create or replace function private.bc_me(p_token text) returns table(member text, role text)
language sql stable security definer set search_path = '' as $$
  select s.member, a.role
  from private.bc_session s join private.bc_auth a on a.member = s.member
  where p_token is not null and length(p_token) between 20 and 200
    and s.token_hash = private.bc_hash(p_token) and s.expires_at > now()
  limit 1
$$;

create or replace function private.bc_new_session(p_member text) returns text
language plpgsql security definer set search_path = '' as $$
declare t text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  insert into private.bc_session (token_hash, member) values (private.bc_hash(t), p_member);
  return t;
end $$;

-- 가입: 첫 가입자는 매니저
create or replace function public.bc_register(p_name text, p_pin text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n text := btrim(coalesce(p_name, '')); mid text; r text;
begin
  if n = '' or length(n) > 12 then return jsonb_build_object('error', '이름은 1~12자로 써 주세요'); end if;
  if coalesce(p_pin, '') !~ '^[0-9]{4,8}$' then return jsonb_build_object('error', 'PIN은 숫자 4~8자리예요'); end if;
  if exists (select 1 from public.bc_docs where col = 'members' and btrim(data->>'name') = n) then
    return jsonb_build_object('error', '이미 있는 이름이에요. 로그인에서 골라 주세요');
  end if;
  r := case when exists (select 1 from private.bc_auth where role = 'manager') then 'member' else 'manager' end;
  mid := 'm' || encode(extensions.gen_random_bytes(6), 'hex');
  insert into public.bc_docs (col, id, data) values ('members', mid, jsonb_build_object(
    'name', n,
    'joined', to_char((now() at time zone 'Asia/Seoul')::date, 'YYYY-MM-DD'),
    'created', (extract(epoch from now()) * 1000)::bigint));
  insert into private.bc_auth (member, pin_hash, role) values (mid, extensions.crypt(p_pin, extensions.gen_salt('bf')), r);
  return jsonb_build_object('token', private.bc_new_session(mid), 'member', mid, 'role', r);
end $$;

-- 로그인: 5번 틀리면 5분 잠금
create or replace function public.bc_login(p_member text, p_pin text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a private.bc_auth%rowtype;
begin
  if not exists (select 1 from public.bc_docs where col = 'members' and id = p_member) then
    return jsonb_build_object('error', '없는 멤버예요');
  end if;
  select * into a from private.bc_auth where member = p_member;
  if not found or a.pin_hash is null then return jsonb_build_object('need_pin', true); end if;
  if a.locked_until is not null and a.locked_until > now() then
    return jsonb_build_object('error', 'PIN을 여러 번 틀려서 잠겼어요. ' || ceil(extract(epoch from a.locked_until - now()) / 60) || '분 뒤에 다시 해 주세요');
  end if;
  if a.pin_hash <> extensions.crypt(coalesce(p_pin, ''), a.pin_hash) then
    update private.bc_auth set
      locked_until = case when fails + 1 >= 5 then now() + interval '5 minutes' else null end,
      fails = case when fails + 1 >= 5 then 0 else fails + 1 end
    where member = p_member;
    return jsonb_build_object('error', case when a.fails + 1 >= 5 then 'PIN을 5번 틀려서 5분 동안 잠겼어요' else 'PIN이 맞지 않아요 (' || (4 - a.fails) || '번 남음)' end);
  end if;
  update private.bc_auth set fails = 0, locked_until = null where member = p_member;
  return jsonb_build_object('token', private.bc_new_session(p_member), 'member', p_member, 'role', a.role);
end $$;

-- 매니저가 추가했거나 PIN이 초기화된 멤버가 처음 PIN 정하기
create or replace function public.bc_claim(p_member text, p_pin text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a private.bc_auth%rowtype;
begin
  if coalesce(p_pin, '') !~ '^[0-9]{4,8}$' then return jsonb_build_object('error', 'PIN은 숫자 4~8자리예요'); end if;
  if not exists (select 1 from public.bc_docs where col = 'members' and id = p_member) then
    return jsonb_build_object('error', '없는 멤버예요');
  end if;
  select * into a from private.bc_auth where member = p_member;
  if found and a.pin_hash is not null then return jsonb_build_object('error', '이미 PIN이 있어요. 로그인해 주세요'); end if;
  insert into private.bc_auth (member, pin_hash) values (p_member, extensions.crypt(p_pin, extensions.gen_salt('bf')))
  on conflict (member) do update set pin_hash = excluded.pin_hash, fails = 0, locked_until = null;
  select * into a from private.bc_auth where member = p_member;
  return jsonb_build_object('token', private.bc_new_session(p_member), 'member', p_member, 'role', a.role);
end $$;

create or replace function public.bc_whoami(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('member', m.member, 'role', m.role) from private.bc_me(p_token) m
$$;

create or replace function public.bc_logout(p_token text) returns void
language sql security definer set search_path = '' as $$
  update private.bc_session set expires_at = now() where token_hash = private.bc_hash(coalesce(p_token, ''))
$$;

create or replace function public.bc_change_pin(p_token text, p_old text, p_new text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u record; a private.bc_auth%rowtype;
begin
  select * into u from private.bc_me(p_token);
  if u.member is null then return jsonb_build_object('error', '다시 로그인해 주세요'); end if;
  if coalesce(p_new, '') !~ '^[0-9]{4,8}$' then return jsonb_build_object('error', '새 PIN은 숫자 4~8자리예요'); end if;
  select * into a from private.bc_auth where member = u.member;
  if a.pin_hash <> extensions.crypt(coalesce(p_old, ''), a.pin_hash) then return jsonb_build_object('error', '지금 PIN이 맞지 않아요'); end if;
  update private.bc_auth set pin_hash = extensions.crypt(p_new, extensions.gen_salt('bf')) where member = u.member;
  return jsonb_build_object('ok', true);
end $$;

-- 매니저 전용: PIN 초기화, 매니저 지정/해제
create or replace function public.bc_admin(p_token text, p_action text, p_member text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u record; cur text;
begin
  select * into u from private.bc_me(p_token);
  if u.member is null or u.role <> 'manager' then return jsonb_build_object('error', '매니저만 할 수 있어요'); end if;
  if not exists (select 1 from public.bc_docs where col = 'members' and id = p_member) then
    return jsonb_build_object('error', '없는 멤버예요');
  end if;
  insert into private.bc_auth (member) values (p_member) on conflict (member) do nothing;
  select role into cur from private.bc_auth where member = p_member;
  if p_action = 'reset_pin' then
    update private.bc_auth set pin_hash = null, fails = 0, locked_until = null where member = p_member;
    update private.bc_session set expires_at = now() where member = p_member and expires_at > now();
  elsif p_action in ('manager', 'member') then
    if p_action = 'member' and cur = 'manager' and (select count(*) from private.bc_auth where role = 'manager') <= 1 then
      return jsonb_build_object('error', '매니저가 최소 한 명은 있어야 해요');
    end if;
    update private.bc_auth set role = p_action where member = p_member;
  else
    return jsonb_build_object('error', '알 수 없는 요청이에요');
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- 멤버 목록에 PIN 있음/매니저 여부만 보여주기 (매니저 설정 화면용)
create or replace function public.bc_roster(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare u record;
begin
  select * into u from private.bc_me(p_token);
  if u.member is null or u.role <> 'manager' then return '{}'::jsonb; end if;
  return coalesce((select jsonb_object_agg(member, jsonb_build_object('role', role, 'pin', pin_hash is not null)) from private.bc_auth), '{}'::jsonb);
end $$;

-- 모든 쓰기는 여기로: 서버가 로그인과 권한을 확인
create or replace function public.bc_put(p_token text, p_col text, p_id text, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u record; cur jsonb; mgr boolean; d jsonb := p_data;
begin
  select * into u from private.bc_me(p_token);
  if u.member is null then return jsonb_build_object('error', 'login_required'); end if;
  mgr := u.role = 'manager';
  if coalesce(p_id, '') !~ '^[A-Za-z0-9_.:-]{1,80}$' then return jsonb_build_object('error', 'bad id'); end if;
  if d is null or jsonb_typeof(d) <> 'object' or length(d::text) > 300000 then return jsonb_build_object('error', 'bad data'); end if;
  select data into cur from public.bc_docs where col = p_col and id = p_id;
  if p_col in ('posts', 'comments') then
    if cur is not null and cur->>'member' is distinct from u.member and not mgr then return jsonb_build_object('error', 'forbidden'); end if;
    d := d || jsonb_build_object('member', coalesce(cur->>'member', u.member));
  elsif p_col = 'theme' then
    if p_id <> 'main' then return jsonb_build_object('error', 'bad id'); end if;
    d := d || jsonb_build_object('by', u.member);
  elsif p_col = 'members' then
    if not mgr and (cur is null or p_id <> u.member) then return jsonb_build_object('error', 'forbidden'); end if;
  elsif p_col in ('books', 'att', 'settings', 'notices') then
    if not mgr then return jsonb_build_object('error', 'manager_only'); end if;
    if p_col = 'notices' then d := d || jsonb_build_object('by', u.member); end if;
  else
    return jsonb_build_object('error', 'bad collection');
  end if;
  insert into public.bc_docs (col, id, data, updated_at) values (p_col, p_id, d, now())
  on conflict (col, id) do update set data = excluded.data, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.bc_del(p_token text, p_col text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u record; cur jsonb; mgr boolean;
begin
  select * into u from private.bc_me(p_token);
  if u.member is null then return jsonb_build_object('error', 'login_required'); end if;
  mgr := u.role = 'manager';
  select data into cur from public.bc_docs where col = p_col and id = p_id;
  if cur is null then return jsonb_build_object('ok', true); end if;
  if p_col in ('posts', 'comments') then
    if cur->>'member' is distinct from u.member and not mgr then return jsonb_build_object('error', 'forbidden'); end if;
  elsif not mgr then
    return jsonb_build_object('error', 'manager_only');
  end if;
  if p_col = 'members' and p_id = u.member then return jsonb_build_object('error', '자기 자신은 뺄 수 없어요'); end if;
  delete from public.bc_docs where col = p_col and id = p_id;
  if p_col = 'members' then
    update private.bc_session set expires_at = now() where member = p_id and expires_at > now();
    update private.bc_auth set pin_hash = null, role = 'member' where member = p_id;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- 알림 구독도 로그인한 계정으로만
create or replace function public.bc_push_sub(p_token text, p_endpoint text, p_sub jsonb, p_prefs jsonb, p_active boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u record;
begin
  select * into u from private.bc_me(p_token);
  if u.member is null then return jsonb_build_object('error', 'login_required'); end if;
  if p_endpoint is null or length(p_endpoint) > 1000 or p_endpoint !~ '^https://' then return jsonb_build_object('error', 'bad endpoint'); end if;
  if p_sub is null or jsonb_typeof(p_sub) <> 'object' or length(p_sub::text) > 4000 then return jsonb_build_object('error', 'bad subscription'); end if;
  insert into private.bc_push (endpoint, member, sub, prefs, active, updated_at)
  values (p_endpoint, u.member, p_sub, coalesce(p_prefs, '{}'::jsonb), coalesce(p_active, true), now())
  on conflict (endpoint) do update set member = excluded.member, sub = excluded.sub, prefs = excluded.prefs, active = excluded.active, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;

-- 예전 구독 통로는 닫기
create or replace function public.bc_subscribe(p_endpoint text, p_member text, p_sub jsonb, p_prefs jsonb, p_active boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'login required';
end $$;

-- 이제 화면에서 바로 쓰기 금지: 읽기만 허용
alter policy "bc_insert" on public.bc_docs with check (false);
alter policy "bc_update" on public.bc_docs using (false) with check (false);
alter policy "bc_delete" on public.bc_docs using (false);

grant execute on function public.bc_register(text, text), public.bc_login(text, text), public.bc_claim(text, text),
  public.bc_whoami(text), public.bc_logout(text), public.bc_change_pin(text, text, text),
  public.bc_admin(text, text, text), public.bc_roster(text), public.bc_put(text, text, text, jsonb),
  public.bc_del(text, text, text), public.bc_push_sub(text, text, jsonb, jsonb, boolean) to anon;
