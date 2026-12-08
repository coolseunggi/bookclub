-- 오늘 조회수 + 구글 드라이브 연결 (마이그레이션 bookclub_stats_drive)
create table if not exists private.bc_stats (day date primary key, views int not null default 0);

create or replace function public.bc_hit(p_inc boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d date := (now() at time zone 'Asia/Seoul')::date; v int;
begin
  if coalesce(p_inc, false) then
    insert into private.bc_stats (day, views) values (d, 1)
    on conflict (day) do update set views = private.bc_stats.views + 1 returning views into v;
  else
    select views into v from private.bc_stats where day = d;
  end if;
  return jsonb_build_object('views', coalesce(v, 0));
end $$;

-- bc_set_drive(p_token, p_url): 매니저만, script.google.com/macros/s/…/exec 주소만, 연결하면 DRIVE_SYNC 호출
-- bc_drive_status(p_token): 매니저만, {connected, last}
-- (본문은 Supabase 마이그레이션 기록 bookclub_stats_drive 참고)
grant execute on function public.bc_hit(boolean) to anon;
