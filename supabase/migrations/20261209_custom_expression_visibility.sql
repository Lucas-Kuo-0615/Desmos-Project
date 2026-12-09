-- Persist the show/hide state for an expression in the shared room.
-- Run this migration in Supabase SQL Editor before using the visibility control.

create or replace function public.collab_manager_set_expression_visibility(
  p_room_id uuid,
  p_item_id text,
  p_hidden boolean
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
  if p_room_id is null or p_item_id is null or length(p_item_id) = 0 then
    raise exception 'Invalid expression visibility request';
  end if;
  if p_hidden is null then
    raise exception 'Visibility must be true or false';
  end if;

  update public.collab_desmos_manager_items
  set content = jsonb_set(
        coalesce(content, '{}'::jsonb),
        '{hidden}',
        to_jsonb(p_hidden),
        true
      ),
      updated_at = now()
  where room_id = p_room_id
    and item_id = p_item_id
    and kind = 'expression'
  returning * into v_item;

  if not found then
    raise exception 'Expression not found';
  end if;

  update public.collab_desmos_rooms
  set manager_revision = manager_revision + 1,
      updated_at = now()
  where room_id = p_room_id
  returning manager_revision into v_revision;

  return jsonb_build_object(
    'item', jsonb_build_object(
      'id', v_item.item_id,
      'kind', v_item.kind,
      'title', v_item.title,
      'parentId', v_item.parent_id,
      'sortOrder', v_item.sort_order,
      'content', v_item.content,
      'updatedBy', v_item.updated_by,
      'updatedAt', v_item.updated_at
    ),
    'revision', v_revision
  );
end;
$$;

revoke all on function public.collab_manager_set_expression_visibility(uuid, text, boolean) from public;
grant execute on function public.collab_manager_set_expression_visibility(uuid, text, boolean) to anon, authenticated;
