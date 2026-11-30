alter table public.app_settings
  add column if not exists allow_15 boolean not null default true;
