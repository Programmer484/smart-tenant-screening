-- Per-property choice of assistant model, and a log of every model call with its cost.

alter table portal.property_staff
  add column assistant_model text not null default 'gpt-6.2-sol'
  check (assistant_model in ('gpt-6.2-sol', 'gpt-6.2-astra'));
grant update (assistant_model) on portal.property_staff to authenticated;

-- Cost is computed at the price in effect when the call was made, so later price changes
-- don't rewrite history. Written only by the server (service role).
create table portal.ai_usage (
  id                  bigint generated always as identity primary key,
  property_id         uuid not null references portal.properties (id) on delete cascade,
  issue_id            uuid references portal.issues (id) on delete set null,
  model               text not null,
  input_tokens        integer not null default 0,
  cached_input_tokens integer not null default 0,
  output_tokens       integer not null default 0,
  cost_usd            numeric(12, 6) not null default 0,
  ok                  boolean not null default true,
  created_at          timestamptz not null default now()
);
create index ai_usage_property_created_idx on portal.ai_usage (property_id, created_at desc);
alter table portal.ai_usage enable row level security;
create policy read on portal.ai_usage for select to authenticated using (portal.is_owner(property_id));
grant select on portal.ai_usage to authenticated;
grant all on portal.ai_usage to service_role;

-- ── Private staff notes move from the property to each issue ───────────────
-- Separate table: residents can read their issue rows, so a column there would leak.
alter table portal.property_staff drop column staff_notes;

create table portal.issue_notes (
  id          bigint generated always as identity primary key,
  issue_id    uuid not null references portal.issues (id) on delete cascade,
  author_id   uuid references auth.users (id),
  author_name text not null,
  body        text not null check (length(body) between 1 and 4000),
  created_at  timestamptz not null default now()
);
create index issue_notes_issue_idx on portal.issue_notes (issue_id, id);
alter table portal.issue_notes enable row level security;
create policy read on portal.issue_notes for select to authenticated
  using (exists (select 1 from portal.issues i where i.id = issue_notes.issue_id and portal.is_staff(i.property_id)));
grant select on portal.issue_notes to authenticated;
grant all on portal.issue_notes to service_role;

create function portal.add_issue_note(p_issue uuid, p_body text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_property uuid; v_name text;
begin
  select property_id into v_property from portal.issues where id = p_issue;
  select display_name into v_name from portal.property_members
  where property_id = v_property and user_id = auth.uid() and revoked_at is null;
  if v_name is null then raise exception 'forbidden' using errcode = '42501'; end if;
  insert into portal.issue_notes (issue_id, author_id, author_name, body) values (p_issue, auth.uid(), v_name, trim(p_body));
end $$;
revoke execute on function portal.add_issue_note(uuid, text) from public, anon;
grant execute on function portal.add_issue_note(uuid, text) to authenticated;
