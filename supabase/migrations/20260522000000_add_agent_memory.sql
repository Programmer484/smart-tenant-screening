alter table public.properties
  add column if not exists agent_memory text not null default '';
