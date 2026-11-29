-- ── Chat Debug Logs ──────────────────────────────────────────────────────────
-- One row per landlord-chat turn. Stores the agent's thought process and
-- generation I/O so you can inspect what happened at any point in a session.
-- (Recovered from the production migration history.)

create table public.chat_debug_logs (
  id              uuid        default gen_random_uuid() primary key,
  user_id         uuid        not null references auth.users (id),
  property_id     uuid        not null references public.properties (id) on delete cascade,
  session_id      text        not null,
  turn_index      integer     not null default 0,
  user_message    text        not null,
  classification  text,
  model           text,
  generation_io   jsonb,
  actions         jsonb,
  debug_trace     jsonb       not null,
  duration_ms     integer,
  error           text,
  created_at      timestamptz not null default now()
);
create index chat_debug_logs_property_session on public.chat_debug_logs (property_id, session_id, turn_index);
create index chat_debug_logs_user on public.chat_debug_logs (user_id, created_at desc);
