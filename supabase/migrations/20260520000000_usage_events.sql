-- ── Usage events ──────────────────────────────────────────────────────────────
-- Per-API-call ledger for token + audio usage. One row per Anthropic call
-- (including each iter of an agent tool loop) or per Whisper transcription.
-- Cost is denormalized at insert time using list prices in lib/pricing.ts.

create table public.usage_events (
  id                     bigserial   primary key,
  user_id                uuid        not null references auth.users (id),
  property_id            uuid        references public.properties (id) on delete set null,
  source                 text        not null check (source in (
                                       'landlord_chat',
                                       'tenant_chat',
                                       'generate_property',
                                       'transcribe'
                                     )),
  provider               text        not null check (provider in ('anthropic','openai')),
  model                  text        not null,
  input_tokens           integer     not null default 0,
  cache_creation_tokens  integer     not null default 0,
  cache_read_tokens      integer     not null default 0,
  output_tokens          integer     not null default 0,
  audio_seconds          numeric,
  cost_usd               numeric(12,6) not null default 0,
  metadata               jsonb,
  created_at             timestamptz not null default now()
);

create index usage_events_user_created_idx on public.usage_events (user_id, created_at desc);
create index usage_events_property_idx     on public.usage_events (property_id);

alter table public.usage_events enable row level security;

-- Landlords can read their own ledger. Inserts only come from the service-role
-- client (in /lib/usage-recorder.ts), which bypasses RLS.
create policy "owners can read their usage" on public.usage_events
  for select using (auth.uid() = user_id);
