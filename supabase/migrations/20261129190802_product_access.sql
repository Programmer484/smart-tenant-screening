-- One sign-in (auth.users) for every product; access per product lives here.
-- Replaces screening_access. Portal access is granted by accepting an invitation.

create table public.product_access (
  user_id    uuid not null references auth.users (id) on delete cascade,
  product    text not null check (product in ('screening', 'portal')),
  created_at timestamptz not null default now(),
  primary key (user_id, product)
);
alter table public.product_access enable row level security;
create policy "read own product access" on public.product_access
  for select to authenticated using (user_id = auth.uid());
grant select on public.product_access to authenticated;
revoke insert, update, delete, truncate on public.product_access from anon, authenticated;

insert into public.product_access (user_id, product, created_at)
select user_id, 'screening', created_at from public.screening_access;
-- Today's accounts are the landlords; give them the portal too.
insert into public.product_access (user_id, product) select id, 'portal' from auth.users
on conflict do nothing;

create function public.has_product(p_product text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.product_access where user_id = auth.uid() and product = p_product);
$$;
revoke execute on function public.has_product(text) from public, anon;
grant execute on function public.has_product(text) to authenticated;

create or replace function public.grant_screening_on_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.raw_user_meta_data ->> 'signup_product' = 'screening' then
    insert into public.product_access (user_id, product) values (new.id, 'screening') on conflict do nothing;
  end if;
  return new;
end $$;

drop policy "screening access required" on public.properties;
drop policy "screening access required for update" on public.properties;
drop policy "screening access required for delete" on public.properties;
drop policy "screening access required" on public.system_errors;
create policy "screening access required" on public.properties as restrictive for insert to authenticated
  with check (public.has_product('screening'));
create policy "screening access required for update" on public.properties as restrictive for update to authenticated
  using (public.has_product('screening')) with check (public.has_product('screening'));
create policy "screening access required for delete" on public.properties as restrictive for delete to authenticated
  using (public.has_product('screening'));
create policy "screening access required" on public.system_errors as restrictive for insert to authenticated
  with check (public.has_product('screening'));

-- ponytail: compatibility view for the screening deploy that predates product_access;
-- drop it once that deploy is gone.
drop table public.screening_access;
create view public.screening_access with (security_invoker = true) as
  select user_id, created_at from public.product_access where product = 'screening';
grant select on public.screening_access to authenticated;

-- ── Portal: creating a property needs portal access; invitations grant it ────
create or replace function portal.create_property(p_name text, p_display_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if auth.uid() is null or not public.has_product('portal') then raise exception 'forbidden' using errcode = '42501'; end if;
  insert into portal.properties (name, created_by) values (trim(p_name), auth.uid()) returning id into v_id;
  insert into portal.property_staff (property_id) values (v_id);
  insert into portal.property_members (property_id, user_id, role, display_name)
  values (v_id, auth.uid(), 'owner', coalesce(nullif(trim(p_display_name), ''), 'Owner'));
  return v_id;
end $$;

create or replace function portal.accept_invitation(p_token text, p_full_name text)
returns table (role text, property_id uuid)
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_inv portal.invitations; v_email text; v_confirmed timestamptz; v_name text;
begin
  select * into v_inv from portal.invitations
  where token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex') for update;
  if not found then raise exception 'invalid invitation'; end if;
  if v_inv.accepted_by is not null then
    if v_inv.accepted_by = v_uid then return query select v_inv.role, v_inv.property_id; return; end if;
    raise exception 'invitation already used';
  end if;
  if v_inv.revoked_at is not null or v_inv.expires_at < now() then raise exception 'invitation expired'; end if;

  -- ponytail: trusts email_confirmed_at; that is only proof of ownership while email confirmations are on.
  select lower(u.email), u.email_confirmed_at into v_email, v_confirmed from auth.users u where u.id = v_uid;
  if v_email is distinct from v_inv.email or v_confirmed is null then
    raise exception 'this invitation was sent to a different email address';
  end if;

  v_name := coalesce(nullif(trim(p_full_name), ''), nullif(v_inv.display_name, ''), v_email);
  if v_inv.role = 'manager' then
    insert into portal.property_members (property_id, user_id, role, display_name)
    values (v_inv.property_id, v_uid, 'manager', v_name)
    on conflict on constraint property_members_pkey do update set revoked_at = null;
  else
    insert into portal.residents (user_id, full_name) values (v_uid, v_name)
    on conflict on constraint residents_pkey do nothing;
    insert into portal.tenancies (resident_id, unit_id) values (v_uid, v_inv.unit_id)
    on conflict (resident_id, unit_id) where ended_at is null do nothing;
  end if;
  insert into public.product_access (user_id, product) values (v_uid, 'portal') on conflict do nothing;
  update portal.invitations set accepted_at = now(), accepted_by = v_uid where id = v_inv.id;
  return query select v_inv.role, v_inv.property_id;
end $$;
