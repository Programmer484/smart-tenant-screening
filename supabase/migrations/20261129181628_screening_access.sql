-- Explicit screening access. Portal-only accounts (invited residents/managers) share auth.users
-- but must not use screening routes, actions or writes. Login and authorization stay separate.

create table public.screening_access (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.screening_access enable row level security;
create policy "read own screening access" on public.screening_access
  for select to authenticated using (user_id = auth.uid());
grant select on public.screening_access to authenticated;

-- Every account that exists today is a screening landlord (the portal has no users yet).
insert into public.screening_access (user_id) select id from auth.users on conflict do nothing;

-- New screening signups pass signup_product = 'screening' (app/login/page.tsx). Portal sign-ups never do.
create function public.grant_screening_on_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.raw_user_meta_data ->> 'signup_product' = 'screening' then
    insert into public.screening_access (user_id) values (new.id) on conflict do nothing;
  end if;
  return new;
end $$;
revoke execute on function public.grant_screening_on_signup() from public, anon, authenticated;
create trigger grant_screening_on_signup after insert on auth.users
  for each row execute function public.grant_screening_on_signup();

-- Restrictive policies AND with whatever permissive policies exist, so this holds regardless of
-- how the existing owner policies are named.
create policy "screening access required" on public.properties as restrictive for insert to authenticated
  with check (exists (select 1 from public.screening_access a where a.user_id = auth.uid()));
create policy "screening access required for update" on public.properties as restrictive for update to authenticated
  using (exists (select 1 from public.screening_access a where a.user_id = auth.uid()))
  with check (exists (select 1 from public.screening_access a where a.user_id = auth.uid()));
create policy "screening access required for delete" on public.properties as restrictive for delete to authenticated
  using (exists (select 1 from public.screening_access a where a.user_id = auth.uid()));
create policy "screening access required" on public.system_errors as restrictive for insert to authenticated
  with check (exists (select 1 from public.screening_access a where a.user_id = auth.uid()));
