create table public.system_errors (
  id uuid default gen_random_uuid() primary key,
  user_id uuid references auth.users not null,
  property_id uuid references public.properties,
  source text not null,
  error_message text not null,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- RLS
alter table public.system_errors enable row level security;

create policy "Users can view their own system errors"
  on public.system_errors for select
  using (auth.uid() = user_id);

create policy "Users can insert their own system errors"
  on public.system_errors for insert
  with check (auth.uid() = user_id);
