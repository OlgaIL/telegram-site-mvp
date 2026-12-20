alter table posts add column if not exists version_ts timestamptz;
alter table posts add column if not exists source_bot_id bigint;
alter table posts add column if not exists source_update_id bigint;
alter table posts add column if not exists telegram_file_unique_id text;

update posts set version_ts = coalesce(edited_at, published_at, created_at)
where version_ts is null;

create table if not exists telegram_events (
  bot_id bigint not null,
  update_id bigint not null,
  received_at timestamptz not null,
  applied_at timestamptz not null default now(),
  status text not null check (status in ('applied', 'ignored', 'stale')),
  payload jsonb not null,
  primary key (bot_id, update_id)
);

create table if not exists relay_media (
  bot_id bigint not null,
  file_unique_id text not null,
  sha256 text,
  size bigint,
  media_url text,
  stored_at timestamptz,
  primary key (bot_id, file_unique_id)
);

create index if not exists posts_relay_media_idx on posts (source_bot_id, telegram_file_unique_id)
where telegram_file_unique_id is not null;
