-- (Recovered from the production migration history.)
create policy "owners can read their chat debug logs"
  on public.chat_debug_logs for select
  using (auth.uid() = user_id);
