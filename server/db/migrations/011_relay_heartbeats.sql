create table if not exists relay_heartbeats (
  bot_id bigint primary key,
  received_at timestamptz not null,
  sent_at timestamptz not null,
  payload jsonb not null
);
