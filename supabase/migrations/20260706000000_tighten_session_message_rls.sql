-- Tighten RLS on sessions & messages.
--
-- The initial schema shipped anon-reachable write policies:
--   - sessions INSERT  with check (true)
--   - sessions UPDATE  using (true)
--   - messages INSERT  with check (true)
-- These are reachable with the public anon key, letting anyone insert/mutate
-- arbitrary sessions and messages. All legitimate writes go through server
-- Route Handlers using the service-role client (see app/api/chat/route.ts and
-- app/api/session/route.ts), and the service role bypasses RLS entirely, so we
-- drop the permissive policies and pin writes to service_role.

-- Drop the wide-open policies.
drop policy if exists "anyone can create a session"                on public.sessions;
drop policy if exists "session participant can update their session" on public.sessions;
drop policy if exists "anyone can insert messages"                 on public.messages;

-- Re-add writes, restricted to service_role only. (service_role already
-- bypasses RLS; these explicit policies document intent and ensure no other
-- role — including anon — can write even if RLS bypass behaviour changes.)
create policy "service role can insert sessions"
  on public.sessions for insert
  to service_role
  with check (true);

create policy "service role can update sessions"
  on public.sessions for update
  to service_role
  using (true)
  with check (true);

create policy "service role can insert messages"
  on public.messages for insert
  to service_role
  with check (true);

-- Existing landlord-owned SELECT policies on sessions and messages are left
-- unchanged.
