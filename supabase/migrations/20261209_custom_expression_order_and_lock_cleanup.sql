-- Lock cleanup on tab close and persistent sibling item reordering.
-- Run this migration in Supabase SQL Editor before using the Reorder screen.

create or replace function public.collab_manager_release_client_locks(
  p_room_id uuid,
  p_client_id text
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_released integer;
begin
  if p_room_id is null or p_client_id is null or length(p_client_id) = 0 then
    raise exception 'Invalid lock cleanup request';
  end if;

  delete from public.collab_desmos_manager_locks
  where room_id = p_room_id and client_id = p_client_id;

  get diagnostics v_released = row_count;
  return v_released;
end;
$$;

create or replace function public.collab_manager_reorder_items(
  p_room_id uuid,
  p_parent_id text,
  p_item_ids text[]
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_room_found boolean;
  v_total integer;
  v_found integer;
  v_unique integer;
  v_revision bigint;
begin
  if p_room_id is null then
    raise exception 'Room is required';
  end if;
  p_item_ids := coalesce(p_item_ids, array[]::text[]);

  if exists (
    select 1 from unnest(p_item_ids) as requested(item_id)
    where item_id is null or length(item_id) = 0
  ) then
    raise exception 'Invalid item list';
  end if;

  select exists (
    select 1 from public.collab_desmos_rooms where room_id = p_room_id
  ) into v_room_found;
  if not v_room_found then
    raise exception 'Room not found';
  end if;

  if p_parent_id is not null and not exists (
    select 1 from public.collab_desmos_manager_items
    where room_id = p_room_id and item_id = p_parent_id and kind = 'folder'
  ) then
    raise exception 'Parent folder not found';
  end if;

  select count(*) into v_unique
  from (select distinct item_id from unnest(p_item_ids) as requested(item_id)) as unique_ids;
  if v_unique <> cardinality(p_item_ids) then
    raise exception 'The item list contains duplicates';
  end if;

  select count(*) into v_total
  from public.collab_desmos_manager_items
  where room_id = p_room_id and parent_id is not distinct from p_parent_id;

  select count(*) into v_found
  from public.collab_desmos_manager_items
  where room_id = p_room_id
    and parent_id is not distinct from p_parent_id
    and item_id = any(p_item_ids);

  if v_total <> cardinality(p_item_ids) or v_found <> cardinality(p_item_ids) then
    raise exception 'The items in this Folder changed. Reopen the order screen and try again.';
  end if;

  update public.collab_desmos_manager_items as manager_item
  set sort_order = requested.position::integer - 1,
      updated_at = now()
  from unnest(p_item_ids) with ordinality as requested(item_id, position)
  where manager_item.room_id = p_room_id
    and manager_item.item_id = requested.item_id
    and manager_item.parent_id is not distinct from p_parent_id;

  update public.collab_desmos_rooms
  set manager_revision = manager_revision + 1,
      updated_at = now()
  where room_id = p_room_id
  returning manager_revision into v_revision;

  return jsonb_build_object(
    'revision', v_revision,
    'parentId', p_parent_id,
    'itemCount', cardinality(p_item_ids)
  );
end;
$$;

revoke all on function public.collab_manager_release_client_locks(uuid, text) from public;
revoke all on function public.collab_manager_reorder_items(uuid, text, text[]) from public;

grant execute on function public.collab_manager_release_client_locks(uuid, text) to anon, authenticated;
grant execute on function public.collab_manager_reorder_items(uuid, text, text[]) to anon, authenticated;
