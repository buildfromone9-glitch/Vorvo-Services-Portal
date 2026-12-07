-- Social Studio (hidden /studio page): social media scheduler tables.
-- Run once in the Supabase SQL Editor.
-- RLS is enabled with NO policies, so only the server (service role key) can read or write.
-- Channel credentials live in social_channels.config and are never sent to the browser.

create table if not exists social_channels (
  id bigint generated always as identity primary key,
  type text not null,
  name text not null,
  config jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table social_channels drop constraint if exists social_channels_type_check;
alter table social_channels add constraint social_channels_type_check
  check (type in ('bluesky', 'mastodon', 'reminder', 'youtube', 'instagram', 'tiktok'));

create table if not exists social_posts (
  id bigint generated always as identity primary key,
  text text not null default '',
  media jsonb not null default '[]'::jsonb,
  status text not null check (status in ('draft', 'scheduled', 'sending', 'sent', 'failed', 'due')),
  scheduled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists social_posts_due_idx on social_posts (status, scheduled_at);

create table if not exists social_deliveries (
  id bigint generated always as identity primary key,
  post_id bigint not null references social_posts(id) on delete cascade,
  channel_id bigint not null references social_channels(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'reminder')),
  url text,
  error text,
  sent_at timestamptz
);
create index if not exists social_deliveries_post_idx on social_deliveries (post_id);

create table if not exists social_settings (
  key text primary key,
  value jsonb not null
);

alter table social_channels   enable row level security;
alter table social_posts      enable row level security;
alter table social_deliveries enable row level security;
alter table social_settings   enable row level security;

-- Public bucket for post images. File names are random, and the images are meant to be posted publicly anyway.
insert into storage.buckets (id, name, public)
values ('social-media', 'social-media', true)
on conflict (id) do nothing;
