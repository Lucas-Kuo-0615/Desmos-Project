-- Custom Expression Manager schema.
-- Run this migration in Supabase SQL Editor before deploying the matching app.
-- Existing rooms and their graph_state settings are preserved. Legacy Desmos items
-- are copied to normalized rows; legacy image expressions are intentionally omitted.

alter table public.collab_desmos_rooms
  add column if not exists manager_revision bigint not null default 0;

create table if not exists public.collab_desmos_manager_items (
  room_id uuid not null references public.collab_desmos_rooms(room_id) on delete cascade,
  item_id text not null,
  kind text not null check (kind in ('expression', 'note', 'table', 'folder', 'slider')),
  title text not null default '',
  parent_id text,
  sort_order integer not null default 0,
  content jsonb not null default '{}'::jsonb,
  updated_by text not null default '',
  updated_at timestamptz not null default now(),
  primary key (room_id, item_id)
);

create index if not exists collab_desmos_manager_items_room_parent_order_idx
  on public.collab_desmos_manager_items(room_id, parent_id, sort_order);

create table if not exists public.collab_desmos_manager_locks (
  room_id uuid not null references public.collab_desmos_rooms(room_id) on delete cascade,
  item_id text not null,
  client_id text not null,
  editor_name text not null default 'Teammate',
  expires_at timestamptz not null,
  primary key (room_id, item_id)
);

alter table public.collab_desmos_manager_items enable row level security;
alter table public.collab_desmos_manager_locks enable row level security;
revoke all on public.collab_desmos_manager_items from anon, authenticated;
revoke all on public.collab_desmos_manager_locks from anon, authenticated;

-- One-time migration of legacy Desmos state to the new item model.
-- Folder hierarchy is retained through folderId; image rows are intentionally skipped.
with legacy_source as (
  select
    r.room_id,
    case
      when jsonb_typeof(r.graph_state->'expressions') = 'array'
        then r.graph_state->'expressions'
      when jsonb_typeof(r.graph_state->'expressions'->'list') = 'array'
        then r.graph_state->'expressions'->'list'
      else '[]'::jsonb
    end as expressions
  from public.collab_desmos_rooms r
),
legacy_rows as (
  select
    s.room_id,
    e.value as expression,
    e.ordinality::integer as ordinal
  from legacy_source s
  cross join lateral jsonb_array_elements(s.expressions)
    with ordinality as e(value, ordinality)
),
normalized as (
  select
    room_id,
    coalesce(nullif(expression->>'id', ''), 'legacy_' || ordinal::text) as item_id,
    case
      when expression->>'type' = 'folder' then 'folder'
      when expression->>'type' = 'table' then 'table'
      when expression->>'type' = 'text' then 'note'
      when expression ? 'sliderBounds' then 'slider'
      else 'expression'
    end as kind,
    coalesce(nullif(expression->>'title', ''), nullif(expression->>'label', ''),
             nullif(expression->>'id', ''), 'Untitled item') as title,
    nullif(expression->>'folderId', '') as parent_id,
    ordinal as sort_order,
    case
      when expression->>'type' = 'folder' then '{}'::jsonb
      when expression->>'type' = 'table' then
        jsonb_build_object('columns', coalesce(expression->'columns', '[]'::jsonb))
      when expression->>'type' = 'text' then
        jsonb_build_object('text', coalesce(expression->>'text', ''))
      when expression ? 'sliderBounds' then
        jsonb_build_object(
          'variable',
          coalesce(
            (regexp_match(coalesce(expression->>'latex', ''), '^[[:space:]]*([A-Za-z][A-Za-z0-9_]*)[[:space:]]*='))[1],
            'a'
          ),
          'value',
          coalesce(
            nullif((regexp_match(coalesce(expression->>'latex', ''), '=[[:space:]]*(-?[0-9]+([.][0-9]+)?)[[:space:]]*$'))[1], '')::numeric,
            1
          ),
          'min', coalesce(expression->'sliderBounds'->>'min', '0'),
          'max', coalesce(expression->'sliderBounds'->>'max', '10'),
          'step', coalesce(expression->'sliderBounds'->>'step', '1')
        )
      else
        jsonb_build_object(
          'latex', coalesce(expression->>'latex', ''),
          'color', coalesce(expression->>'color', '#326fd1'),
          'lineWidth', coalesce(expression->'lineWidth', '2.5'::jsonb),
          'lineOpacity', coalesce(expression->'lineOpacity', '0.9'::jsonb),
          'lineStyle', coalesce(expression->>'lineStyle', 'SOLID')
        )
    end || jsonb_build_object('desmos', expression) as content
  from legacy_rows
  where coalesce(expression->>'type', '') <> 'image'
)
insert into public.collab_desmos_manager_items
  (room_id, item_id, kind, title, parent_id, sort_order, content, updated_by)
select
  room_id, item_id, kind, title, parent_id, sort_order, content, 'Migration'
from normalized
on conflict (room_id, item_id) do nothing;

create or replace function public.collab_manager_list(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_items jsonb;
  v_locks jsonb;
  v_revision bigint;
begin
  if not exists (select 1 from public.collab_desmos_rooms where room_id = p_room_id) then
    raise exception 'Room not found';
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', i.item_id,
      'kind', i.kind,
      'title', i.title,
      'parentId', i.parent_id,
      'sortOrder', i.sort_order,
      'content', i.content,
      'updatedBy', i.updated_by,
      'updatedAt', i.updated_at
    ) order by i.sort_order, i.updated_at, i.item_id
  ), '[]'::jsonb)
  into v_items
  from public.collab_desmos_manager_items i
  where i.room_id = p_room_id;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'itemId', l.item_id,
      'clientId', l.client_id,
      'editorName', l.editor_name,
      'expiresAt', l.expires_at
    )
  ), '[]'::jsonb)
  into v_locks
  from public.collab_desmos_manager_locks l
  where l.room_id = p_room_id and l.expires_at > now();

  select manager_revision into v_revision
  from public.collab_desmos_rooms
  where room_id = p_room_id;

  return jsonb_build_object(
    'items', v_items,
    'locks', v_locks,
    'revision', coalesce(v_revision, 0)
  );
end;
$$;

create or replace function public.collab_manager_acquire_lock(
  p_room_id uuid,
  p_item_id text,
  p_client_id text,
  p_editor_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_lock public.collab_desmos_manager_locks%rowtype;
begin
  if p_item_id is null or length(p_item_id) = 0 or length(p_item_id) > 200
     or p_client_id is null or length(p_client_id) = 0 then
    raise exception 'Invalid lock request';
  end if;

  insert into public.collab_desmos_manager_locks
    (room_id, item_id, client_id, editor_name, expires_at)
  values
    (p_room_id, p_item_id, p_client_id,
     coalesce(nullif(p_editor_name, ''), 'Teammate'), now() + interval '90 seconds')
  on conflict (room_id, item_id) do update
    set client_id = excluded.client_id,
        editor_name = excluded.editor_name,
        expires_at = excluded.expires_at
    where public.collab_desmos_manager_locks.expires_at <= now()
       or public.collab_desmos_manager_locks.client_id = excluded.client_id;

  select * into v_lock
  from public.collab_desmos_manager_locks
  where room_id = p_room_id and item_id = p_item_id;

  return jsonb_build_object(
    'acquired', v_lock.client_id = p_client_id and v_lock.expires_at > now(),
    'clientId', v_lock.client_id,
    'editorName', v_lock.editor_name,
    'expiresAt', v_lock.expires_at
  );
end;
$$;

create or replace function public.collab_manager_release_lock(
  p_room_id uuid,
  p_item_id text,
  p_client_id text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.collab_desmos_manager_locks
  where room_id = p_room_id and item_id = p_item_id and client_id = p_client_id;
  return true;
end;
$$;

create or replace function public.collab_manager_save_item(
  p_room_id uuid,
  p_item_id text,
  p_kind text,
  p_title text,
  p_parent_id text,
  p_content jsonb,
  p_sort_order integer,
  p_client_id text,
  p_editor_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item public.collab_desmos_manager_items%rowtype;
  v_revision bigint;
begin
  if p_kind not in ('expression', 'note', 'table', 'folder', 'slider') then
    raise exception 'Unsupported item type';
  end if;
  if p_item_id is null or length(p_item_id) = 0 or length(p_item_id) > 200 then
    raise exception 'Invalid item ID';
  end if;
  if p_content is null or jsonb_typeof(p_content) <> 'object' then
    raise exception 'Item content must be an object';
  end if;
  if pg_column_size(p_content) > 200000 then
    raise exception 'Item is too large';
  end if;

  perform 1
  from public.collab_desmos_manager_locks
  where room_id = p_room_id and item_id = p_item_id
    and client_id = p_client_id and expires_at > now()
  for update;
  if not found then
    raise exception 'Edit lock expired or belongs to another collaborator';
  end if;

  if p_parent_id is not null and not exists (
    select 1 from public.collab_desmos_manager_items
    where room_id = p_room_id and item_id = p_parent_id and kind = 'folder'
  ) then
    raise exception 'Parent folder not found';
  end if;

  insert into public.collab_desmos_manager_items
    (room_id, item_id, kind, title, parent_id, sort_order, content, updated_by, updated_at)
  values
    (p_room_id, p_item_id, p_kind, coalesce(p_title, ''), p_parent_id,
     coalesce(p_sort_order, 0), p_content,
     coalesce(nullif(p_editor_name, ''), 'Teammate'), now())
  on conflict (room_id, item_id) do update
    set kind = excluded.kind,
        title = excluded.title,
        parent_id = excluded.parent_id,
        sort_order = excluded.sort_order,
        content = excluded.content,
        updated_by = excluded.updated_by,
        updated_at = now()
  returning * into v_item;

  update public.collab_desmos_rooms
  set manager_revision = manager_revision + 1,
      updated_at = now()
  where room_id = p_room_id
  returning manager_revision into v_revision;

  return jsonb_build_object(
    'item', jsonb_build_object(
      'id', v_item.item_id, 'kind', v_item.kind, 'title', v_item.title,
      'parentId', v_item.parent_id, 'sortOrder', v_item.sort_order,
      'content', v_item.content, 'updatedBy', v_item.updated_by,
      'updatedAt', v_item.updated_at
    ),
    'revision', v_revision
  );
end;
$$;

create or replace function public.collab_manager_delete_item(
  p_room_id uuid,
  p_item_id text,
  p_client_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_revision bigint;
begin
  perform 1
  from public.collab_desmos_manager_locks
  where room_id = p_room_id and item_id = p_item_id
    and client_id = p_client_id and expires_at > now()
  for update;
  if not found then
    raise exception 'Edit lock expired or belongs to another collaborator';
  end if;

  if exists (
    select 1 from public.collab_desmos_manager_items
    where room_id = p_room_id and parent_id = p_item_id
  ) then
    raise exception 'This folder is not empty. Move or delete its contents first.';
  end if;

  delete from public.collab_desmos_manager_items
  where room_id = p_room_id and item_id = p_item_id;

  delete from public.collab_desmos_manager_locks
  where room_id = p_room_id and item_id = p_item_id;

  update public.collab_desmos_rooms
  set manager_revision = manager_revision + 1,
      updated_at = now()
  where room_id = p_room_id
  returning manager_revision into v_revision;

  return jsonb_build_object('deleted', true, 'revision', v_revision);
end;
$$;

create or replace function public.collab_manager_update_slider(
  p_room_id uuid,
  p_item_id text,
  p_value numeric,
  p_client_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item public.collab_desmos_manager_items%rowtype;
  v_content jsonb;
  v_min numeric;
  v_max numeric;
  v_revision bigint;
begin
  perform 1
  from public.collab_desmos_manager_locks
  where room_id = p_room_id and item_id = p_item_id
    and client_id = p_client_id and expires_at > now()
  for update;
  if not found then
    raise exception 'Slider lock expired or belongs to another collaborator';
  end if;

  select * into v_item
  from public.collab_desmos_manager_items
  where room_id = p_room_id and item_id = p_item_id and kind = 'slider'
  for update;
  if not found then
    raise exception 'Slider not found';
  end if;

  v_content := v_item.content;
  v_min := coalesce(nullif(v_content->>'min', '')::numeric, 0);
  v_max := coalesce(nullif(v_content->>'max', '')::numeric, 10);
  if p_value < v_min or p_value > v_max then
    raise exception 'Slider value is outside its bounds';
  end if;

  v_content := jsonb_set(v_content, '{value}', to_jsonb(p_value), true);
  update public.collab_desmos_manager_items
  set content = v_content, updated_at = now()
  where room_id = p_room_id and item_id = p_item_id
  returning * into v_item;

  update public.collab_desmos_rooms
  set manager_revision = manager_revision + 1,
      updated_at = now()
  where room_id = p_room_id
  returning manager_revision into v_revision;

  return jsonb_build_object(
    'itemId', v_item.item_id,
    'content', v_item.content,
    'revision', v_revision
  );
end;
$$;

revoke all on function public.collab_manager_list(uuid) from public;
revoke all on function public.collab_manager_acquire_lock(uuid, text, text, text) from public;
revoke all on function public.collab_manager_release_lock(uuid, text, text) from public;
revoke all on function public.collab_manager_save_item(uuid, text, text, text, text, jsonb, integer, text, text) from public;
revoke all on function public.collab_manager_delete_item(uuid, text, text) from public;
revoke all on function public.collab_manager_update_slider(uuid, text, numeric, text) from public;

grant execute on function public.collab_manager_list(uuid) to anon, authenticated;
grant execute on function public.collab_manager_acquire_lock(uuid, text, text, text) to anon, authenticated;
grant execute on function public.collab_manager_release_lock(uuid, text, text) to anon, authenticated;
grant execute on function public.collab_manager_save_item(uuid, text, text, text, text, jsonb, integer, text, text) to anon, authenticated;
grant execute on function public.collab_manager_delete_item(uuid, text, text) to anon, authenticated;
grant execute on function public.collab_manager_update_slider(uuid, text, numeric, text) to anon, authenticated;
