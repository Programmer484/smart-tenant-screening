-- Bring the repo's migrations in line with production, which was edited outside migrations.
-- Written to be safe on both: on production most statements are no-ops; on a fresh local
-- database they turn the initial schema into what production actually runs.

-- ── Policies: production's names and set ─────────────────────────────────────
drop policy if exists "owners can manage their properties"            on public.properties;
drop policy if exists "owners can read sessions for their properties" on public.sessions;
drop policy if exists "anyone can create a session"                   on public.sessions;
drop policy if exists "session participant can update their session"  on public.sessions;
drop policy if exists "owners can read messages for their properties" on public.messages;
drop policy if exists "anyone can insert messages"                    on public.messages;

drop policy if exists "own properties" on public.properties;
create policy "own properties" on public.properties for all
  using (auth.uid() = user_id);

drop policy if exists "landlord reads own sessions" on public.sessions;
create policy "landlord reads own sessions" on public.sessions for select
  using (exists (select 1 from public.properties where properties.id = sessions.property_id and properties.user_id = auth.uid()));
drop policy if exists "landlord deletes own sessions" on public.sessions;
create policy "landlord deletes own sessions" on public.sessions for delete
  using (exists (select 1 from public.properties where properties.id = sessions.property_id and properties.user_id = auth.uid()));

drop policy if exists "landlord reads own messages" on public.messages;
create policy "landlord reads own messages" on public.messages for select
  using (exists (select 1 from public.sessions join public.properties on properties.id = sessions.property_id
                 where sessions.id = messages.session_id and properties.user_id = auth.uid()));
drop policy if exists "landlord deletes own messages" on public.messages;
create policy "landlord deletes own messages" on public.messages for delete
  using (exists (select 1 from public.sessions join public.properties on properties.id = sessions.property_id
                 where sessions.id = messages.session_id and properties.user_id = auth.uid()));

alter table public.chat_debug_logs enable row level security;

-- ── Cascading deletes (production behaviour) ─────────────────────────────────
alter table public.properties drop constraint if exists properties_user_id_fkey,
  add constraint properties_user_id_fkey foreign key (user_id) references auth.users (id) on delete cascade;
alter table public.sessions drop constraint if exists sessions_property_id_fkey,
  add constraint sessions_property_id_fkey foreign key (property_id) references public.properties (id) on delete cascade;
alter table public.messages drop constraint if exists messages_session_id_fkey,
  add constraint messages_session_id_fkey foreign key (session_id) references public.sessions (id) on delete cascade;

-- ── Lookup indexes (missing in production) ───────────────────────────────────
create index if not exists sessions_property_id_idx on public.sessions (property_id);
create index if not exists messages_session_id_idx  on public.messages (session_id);
create index if not exists properties_user_id_idx   on public.properties (user_id);

-- ── updated_at: the app sets it explicitly; production has no triggers ──────
drop trigger if exists properties_updated_at on public.properties;
drop trigger if exists sessions_updated_at on public.sessions;
drop function if exists public.set_updated_at();

-- ── Grants: Supabase's standard API grants, RLS does the gating ─────────────
grant select, insert, update, delete on all tables in schema public to anon, authenticated, service_role;
grant usage, select on all sequences in schema public to anon, authenticated, service_role;
-- screening_access is written only by the signup trigger and migrations.
revoke insert, update, delete, truncate on public.screening_access from anon, authenticated;

-- ── Advisor fixes for production-only functions ──────────────────────────────
do $$ begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
  if to_regprocedure('public.handle_profiles_updated_at()') is not null then
    alter function public.handle_profiles_updated_at() set search_path = '';
  end if;
end $$;
