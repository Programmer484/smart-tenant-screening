-- Tenant portal schema. Owned by the portal app (portal/); the screening app never touches it.
-- Reads go through RLS. Every write except owner edits of property details goes through
-- the security-definer functions below, which check auth.uid() themselves.

create schema portal;
grant usage on schema portal to authenticated, service_role;

-- ── Properties ────────────────────────────────────────────────────────────────
create table portal.properties (
  id             uuid primary key default gen_random_uuid(),
  name           text not null check (length(name) between 1 and 200),
  address        text not null default '',
  resident_info  text not null default '',  -- shown to residents
  urgent_contact text not null default '',  -- shown to residents for hazards
  created_by     uuid not null references auth.users (id),
  created_at     timestamptz not null default now()
);

-- Staff-only property fields live apart so residents can never select them.
create table portal.property_staff (
  property_id        uuid primary key references portal.properties (id) on delete cascade,
  assistant_guidance text not null default '',  -- landlord-approved, sent to the model
  staff_notes        text not null default ''   -- private, never sent to the model
);

create table portal.units (
  id          uuid primary key default gen_random_uuid(),
  property_id uuid not null references portal.properties (id) on delete cascade,
  label       text not null check (length(label) between 1 and 100),
  unique (property_id, label)
);

create table portal.property_members (
  property_id  uuid not null references portal.properties (id) on delete cascade,
  user_id      uuid not null references auth.users (id),
  role         text not null check (role in ('owner', 'manager')),
  display_name text not null,
  created_at   timestamptz not null default now(),
  revoked_at   timestamptz,
  primary key (property_id, user_id)
);

-- ── Residents ─────────────────────────────────────────────────────────────────
create table portal.residents (
  user_id    uuid primary key references auth.users (id),
  full_name  text not null,
  created_at timestamptz not null default now()
);

create table portal.tenancies (
  id          uuid primary key default gen_random_uuid(),
  resident_id uuid not null references portal.residents (user_id),
  unit_id     uuid not null references portal.units (id),
  started_at  timestamptz not null default now(),
  ended_at    timestamptz
);
create unique index tenancies_one_active on portal.tenancies (resident_id, unit_id) where ended_at is null;

create table portal.invitations (
  id           uuid primary key default gen_random_uuid(),
  property_id  uuid not null references portal.properties (id) on delete cascade,
  unit_id      uuid references portal.units (id),
  role         text not null check (role in ('resident', 'manager')),
  email        text not null,
  display_name text not null default '',
  token_hash   text not null unique,
  expires_at   timestamptz not null,
  created_by   uuid not null references auth.users (id),
  created_at   timestamptz not null default now(),
  accepted_at  timestamptz,
  accepted_by  uuid references auth.users (id),
  revoked_at   timestamptz,
  check ((role = 'resident') = (unit_id is not null))
);

-- ── Issues ────────────────────────────────────────────────────────────────────
create table portal.issues (
  id                 uuid primary key default gen_random_uuid(),
  tenancy_id         uuid not null references portal.tenancies (id),
  property_id        uuid not null references portal.properties (id),  -- denormalised for access checks
  title              text not null check (length(title) between 1 and 200),
  resolution         text not null default 'open' check (resolution in ('open', 'resolved')),
  responder          text not null default 'assistant' check (responder in ('assistant', 'waiting_staff', 'manager')),
  manager_id         uuid references auth.users (id),
  version            integer not null default 0,
  summary            text,
  urgency            text check (urgency in ('low', 'normal', 'high', 'emergency')),
  recommended_action text,
  staff_reason       text,
  waiting_since      timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index issues_property_idx on portal.issues (property_id, updated_at desc);
create index issues_tenancy_idx on portal.issues (tenancy_id);

create table portal.messages (
  id          uuid primary key default gen_random_uuid(),
  seq         bigint generated always as identity,
  issue_id    uuid not null references portal.issues (id),
  author_kind text not null check (author_kind in ('resident', 'manager', 'assistant', 'system')),
  author_id   uuid references auth.users (id),
  author_name text not null default '',
  body        text not null default '',
  client_id   uuid,  -- retry dedupe key from the sender
  created_at  timestamptz not null default now(),
  unique (issue_id, client_id)
);
create index messages_issue_seq_idx on portal.messages (issue_id, seq);

create table portal.attachments (
  id         uuid primary key default gen_random_uuid(),
  message_id uuid not null references portal.messages (id),
  issue_id   uuid not null references portal.issues (id),
  path       text not null unique,  -- object name in the portal-attachments bucket
  created_at timestamptz not null default now()
);
create index attachments_message_idx on portal.attachments (message_id);

create table portal.issue_events (
  id         bigint generated always as identity primary key,
  issue_id   uuid not null references portal.issues (id),
  kind       text not null,
  actor_id   uuid references auth.users (id),
  data       jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index issue_events_issue_idx on portal.issue_events (issue_id, id);

-- ── Access helpers ────────────────────────────────────────────────────────────
create function portal.is_staff(p_property uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from portal.property_members m
                 where m.property_id = p_property and m.user_id = auth.uid() and m.revoked_at is null);
$$;

create function portal.is_owner(p_property uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from portal.property_members m
                 where m.property_id = p_property and m.user_id = auth.uid()
                   and m.role = 'owner' and m.revoked_at is null);
$$;

create function portal.is_resident_of(p_property uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from portal.tenancies t join portal.units u on u.id = t.unit_id
                 where u.property_id = p_property and t.resident_id = auth.uid() and t.ended_at is null);
$$;

create function portal.is_staff_of_unit(p_unit uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select portal.is_staff((select property_id from portal.units where id = p_unit));
$$;

create function portal.lives_in(p_unit uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from portal.tenancies t
                 where t.unit_id = p_unit and t.resident_id = auth.uid() and t.ended_at is null);
$$;

-- The resident on the issue's (active) tenancy, or active staff of its property.
create function portal.can_access_issue(p_issue uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from portal.issues i
    where i.id = p_issue
      and (portal.is_staff(i.property_id)
           or exists (select 1 from portal.tenancies t
                      where t.id = i.tenancy_id and t.resident_id = auth.uid() and t.ended_at is null)));
$$;

-- Storage object names are "<issue_id>/<file>".
create function portal.can_access_issue_path(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select case when split_part(p_name, '/', 1) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then portal.can_access_issue(split_part(p_name, '/', 1)::uuid) else false end;
$$;

-- ── Row-level security ────────────────────────────────────────────────────────
alter table portal.properties       enable row level security;
alter table portal.property_staff   enable row level security;
alter table portal.units            enable row level security;
alter table portal.property_members enable row level security;
alter table portal.residents        enable row level security;
alter table portal.tenancies        enable row level security;
alter table portal.invitations      enable row level security;
alter table portal.issues           enable row level security;
alter table portal.messages         enable row level security;
alter table portal.attachments      enable row level security;
alter table portal.issue_events     enable row level security;

create policy read on portal.properties for select to authenticated
  using (portal.is_staff(id) or portal.is_resident_of(id));
create policy owner_update on portal.properties for update to authenticated
  using (portal.is_owner(id)) with check (portal.is_owner(id));

create policy read on portal.property_staff for select to authenticated using (portal.is_staff(property_id));
create policy owner_update on portal.property_staff for update to authenticated
  using (portal.is_owner(property_id)) with check (portal.is_owner(property_id));

create policy read on portal.units for select to authenticated
  using (portal.is_staff(property_id) or portal.lives_in(id));
create policy owner_insert on portal.units for insert to authenticated with check (portal.is_owner(property_id));
create policy owner_update on portal.units for update to authenticated
  using (portal.is_owner(property_id)) with check (portal.is_owner(property_id));

create policy read on portal.property_members for select to authenticated
  using (user_id = auth.uid() or portal.is_staff(property_id));

create policy read on portal.residents for select to authenticated
  using (user_id = auth.uid() or exists (
    select 1 from portal.tenancies t where t.resident_id = residents.user_id and portal.is_staff_of_unit(t.unit_id)));

create policy read on portal.tenancies for select to authenticated
  using (resident_id = auth.uid() or portal.is_staff_of_unit(unit_id));

create policy read on portal.invitations for select to authenticated using (portal.is_owner(property_id));

create policy read on portal.issues for select to authenticated using (portal.can_access_issue(id));
create policy read on portal.messages for select to authenticated using (portal.can_access_issue(issue_id));
create policy read on portal.attachments for select to authenticated using (portal.can_access_issue(issue_id));
create policy read on portal.issue_events for select to authenticated
  using (exists (select 1 from portal.issues i where i.id = issue_events.issue_id and portal.is_staff(i.property_id)));

grant select on all tables in schema portal to authenticated;
grant update (name, address, resident_info, urgent_contact) on portal.properties to authenticated;
grant update (assistant_guidance, staff_notes) on portal.property_staff to authenticated;
grant insert (property_id, label), update (label) on portal.units to authenticated;
grant all on all tables in schema portal to service_role;

-- ── Functions: issues and messages ───────────────────────────────────────────
create function portal.create_issue(p_tenancy uuid, p_title text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_property uuid; v_id uuid;
begin
  select u.property_id into v_property
  from portal.tenancies t join portal.units u on u.id = t.unit_id
  where t.id = p_tenancy and t.resident_id = auth.uid() and t.ended_at is null;
  if v_property is null then raise exception 'forbidden' using errcode = '42501'; end if;
  insert into portal.issues (tenancy_id, property_id, title)
  values (p_tenancy, v_property, left(coalesce(nullif(trim(p_title), ''), 'New issue'), 200))
  returning id into v_id;
  insert into portal.issue_events (issue_id, kind, actor_id) values (v_id, 'created', auth.uid());
  return v_id;
end $$;

-- Persist a resident or manager message. Retries with the same client_id return the original row
-- (inserted = false) so the caller must not trigger a second reply. A manager message takes the
-- thread over, which bumps the version and so discards any in-flight assistant reply.
create function portal.post_message(p_issue uuid, p_client_id uuid, p_body text, p_paths text[] default '{}')
returns table (message_id uuid, inserted boolean, responder text, version integer)
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_issue portal.issues;
  v_kind text; v_name text; v_msg uuid; v_path text;
begin
  select * into v_issue from portal.issues where id = p_issue for update;
  if not found then raise exception 'forbidden' using errcode = '42501'; end if;

  select r.full_name into v_name from portal.tenancies t join portal.residents r on r.user_id = t.resident_id
  where t.id = v_issue.tenancy_id and t.resident_id = v_uid and t.ended_at is null;
  if found then v_kind := 'resident';
  else
    select m.display_name into v_name from portal.property_members m
    where m.property_id = v_issue.property_id and m.user_id = v_uid and m.revoked_at is null;
    if not found then raise exception 'forbidden' using errcode = '42501'; end if;
    v_kind := 'manager';
  end if;

  if p_client_id is null then raise exception 'client_id required'; end if;
  select m.id into v_msg from portal.messages m where m.issue_id = p_issue and m.client_id = p_client_id;
  if found then
    return query select v_msg, false, v_issue.responder, v_issue.version; return;
  end if;

  p_body := trim(coalesce(p_body, ''));
  p_paths := coalesce(p_paths, '{}');
  if p_body = '' and cardinality(p_paths) = 0 then raise exception 'empty message'; end if;
  if length(p_body) > 8000 or cardinality(p_paths) > 6 then raise exception 'message too large'; end if;

  if v_kind = 'manager' and (v_issue.responder <> 'manager' or v_issue.manager_id is null) then
    update portal.issues set responder = 'manager', manager_id = v_uid, waiting_since = null where id = p_issue;
    insert into portal.issue_events (issue_id, kind, actor_id, data)
    values (p_issue, 'takeover', v_uid, jsonb_build_object('via', 'reply'));
    insert into portal.messages (issue_id, author_kind, body)
    values (p_issue, 'system', v_name || ' is now handling this conversation.');
  end if;

  insert into portal.messages (issue_id, author_kind, author_id, author_name, body, client_id)
  values (p_issue, v_kind, v_uid, v_name, p_body, p_client_id) returning id into v_msg;

  foreach v_path in array p_paths loop
    -- Only objects this user uploaded into this issue's folder.
    if v_path !~ ('^' || p_issue::text || '/[^/]+$') or not exists (
      select 1 from storage.objects o
      where o.bucket_id = 'portal-attachments' and o.name = v_path and o.owner_id = v_uid::text)
    then raise exception 'invalid attachment'; end if;
    insert into portal.attachments (message_id, issue_id, path) values (v_msg, p_issue, v_path);
  end loop;

  update portal.issues i
  set version = i.version + 1, updated_at = now(),
      resolution = case when v_kind = 'resident' then 'open' else i.resolution end
  where i.id = p_issue;

  return query select v_msg, true, i.responder, i.version from portal.issues i where i.id = p_issue;
end $$;

-- Claim the thread. First claim wins; a second manager gets ok = false and the holder's name.
create function portal.take_over(p_issue uuid) returns table (ok boolean, manager_name text)
language plpgsql security definer set search_path = '' as $$
declare v_issue portal.issues; v_name text; v_holder text;
begin
  select * into v_issue from portal.issues where id = p_issue for update;
  if not found or not portal.is_staff(v_issue.property_id) then raise exception 'forbidden' using errcode = '42501'; end if;
  select display_name into v_name from portal.property_members where property_id = v_issue.property_id and user_id = auth.uid();

  if v_issue.responder = 'manager' and v_issue.manager_id is not null then
    select display_name into v_holder from portal.property_members
    where property_id = v_issue.property_id and user_id = v_issue.manager_id;
    return query select v_issue.manager_id = auth.uid(), v_holder; return;
  end if;

  update portal.issues set responder = 'manager', manager_id = auth.uid(), waiting_since = null,
    version = version + 1, updated_at = now() where id = p_issue;
  insert into portal.issue_events (issue_id, kind, actor_id) values (p_issue, 'takeover', auth.uid());
  insert into portal.messages (issue_id, author_kind, body) values (p_issue, 'system', v_name || ' is now handling this conversation.');
  return query select true, v_name;
end $$;

create function portal.return_to_assistant(p_issue uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_issue portal.issues;
begin
  select * into v_issue from portal.issues where id = p_issue for update;
  if not found or not portal.is_staff(v_issue.property_id) then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_issue.responder = 'assistant' then return; end if;
  update portal.issues set responder = 'assistant', manager_id = null, staff_reason = null, waiting_since = null,
    version = version + 1, updated_at = now() where id = p_issue;
  insert into portal.issue_events (issue_id, kind, actor_id) values (p_issue, 'returned_to_assistant', auth.uid());
  insert into portal.messages (issue_id, author_kind, body) values (p_issue, 'system', 'The assistant is back in this conversation.');
end $$;

create function portal.set_resolution(p_issue uuid, p_resolution text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_property uuid;
begin
  select property_id into v_property from portal.issues where id = p_issue for update;
  if v_property is null or not portal.is_staff(v_property) then raise exception 'forbidden' using errcode = '42501'; end if;
  update portal.issues set resolution = p_resolution, updated_at = now() where id = p_issue;
  insert into portal.issue_events (issue_id, kind, actor_id, data)
  values (p_issue, 'resolution', auth.uid(), jsonb_build_object('resolution', p_resolution));
end $$;

-- Server-only (service role). Publishes a model turn only if nothing happened since generation
-- started (same version) and the assistant still controls the thread. p_body may be null when
-- only escalating (e.g. generation failed).
create function portal.publish_assistant_turn(
  p_issue uuid, p_version integer, p_body text, p_summary text, p_urgency text,
  p_action text, p_needs_staff boolean, p_reason text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_issue portal.issues;
begin
  select * into v_issue from portal.issues where id = p_issue for update;
  if not found or v_issue.version <> p_version or v_issue.responder <> 'assistant' then return false; end if;

  if nullif(trim(p_body), '') is not null then
    insert into portal.messages (issue_id, author_kind, author_name, body) values (p_issue, 'assistant', 'Assistant', p_body);
  end if;
  update portal.issues set
    summary = coalesce(p_summary, summary), urgency = coalesce(p_urgency, urgency),
    recommended_action = coalesce(p_action, recommended_action),
    responder = case when p_needs_staff then 'waiting_staff' else 'assistant' end,
    staff_reason = case when p_needs_staff then p_reason else staff_reason end,
    waiting_since = case when p_needs_staff then now() else waiting_since end,
    version = version + 1, updated_at = now()
  where id = p_issue;
  if p_needs_staff then
    insert into portal.issue_events (issue_id, kind, data) values (p_issue, 'escalated', jsonb_build_object('reason', p_reason));
  end if;
  return true;
end $$;

-- ── Functions: onboarding ─────────────────────────────────────────────────────
create function portal.create_property(p_name text, p_display_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if auth.uid() is null then raise exception 'forbidden' using errcode = '42501'; end if;
  insert into portal.properties (name, created_by) values (trim(p_name), auth.uid()) returning id into v_id;
  insert into portal.property_staff (property_id) values (v_id);
  insert into portal.property_members (property_id, user_id, role, display_name)
  values (v_id, auth.uid(), 'owner', coalesce(nullif(trim(p_display_name), ''), 'Owner'));
  return v_id;
end $$;

-- Returns the raw token once; only its hash is stored.
create function portal.create_invitation(p_property uuid, p_role text, p_email text, p_unit uuid, p_display_name text)
returns text
language plpgsql security definer set search_path = '' as $$
declare v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  if not portal.is_owner(p_property) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_role = 'resident' and not exists (select 1 from portal.units where id = p_unit and property_id = p_property) then
    raise exception 'unit not in property';
  end if;
  if position('@' in coalesce(p_email, '')) = 0 then raise exception 'invalid email'; end if;
  insert into portal.invitations (property_id, unit_id, role, email, display_name, token_hash, expires_at, created_by)
  values (p_property, case when p_role = 'resident' then p_unit end, p_role, lower(trim(p_email)),
          coalesce(trim(p_display_name), ''), encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
          now() + interval '7 days', auth.uid());
  return v_token;
end $$;

-- Safe to retry: the same user accepting again is a no-op.
create function portal.accept_invitation(p_token text, p_full_name text)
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
  update portal.invitations set accepted_at = now(), accepted_by = v_uid where id = v_inv.id;
  return query select v_inv.role, v_inv.property_id;
end $$;

create function portal.revoke_invitation(p_invitation uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update portal.invitations i set revoked_at = now()
  where i.id = p_invitation and i.accepted_at is null and portal.is_owner(i.property_id);
  if not found then raise exception 'forbidden' using errcode = '42501'; end if;
end $$;

create function portal.end_tenancy(p_tenancy uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update portal.tenancies t set ended_at = now()
  from portal.units u
  where t.id = p_tenancy and u.id = t.unit_id and t.ended_at is null and portal.is_owner(u.property_id);
  if not found then raise exception 'forbidden' using errcode = '42501'; end if;
end $$;

create function portal.revoke_member(p_property uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update portal.property_members m set revoked_at = now()
  where m.property_id = p_property and m.user_id = p_user and m.role = 'manager'
    and m.revoked_at is null and portal.is_owner(p_property);
  if not found then raise exception 'forbidden' using errcode = '42501'; end if;
end $$;

revoke execute on all functions in schema portal from public, anon;
grant execute on all functions in schema portal to authenticated, service_role;
revoke execute on function portal.publish_assistant_turn from authenticated;

-- ── Private image bucket ─────────────────────────────────────────────────────
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('portal-attachments', 'portal-attachments', false, 10485760,
        array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif']);

create policy "portal attachments read" on storage.objects for select to authenticated
  using (bucket_id = 'portal-attachments' and portal.can_access_issue_path(name));
create policy "portal attachments upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'portal-attachments' and portal.can_access_issue_path(name));
