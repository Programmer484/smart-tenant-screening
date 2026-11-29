-- Resolving bumps version so an in-flight assistant turn is discarded, and a resident reply
-- that reopens a resolved issue is logged like a manual reopen.

create or replace function portal.post_message(p_issue uuid, p_client_id uuid, p_body text, p_paths text[] default '{}')
returns table (message_id uuid, inserted boolean, responder text, version integer)
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_issue portal.issues;
  v_kind text; v_name text; v_msg uuid; v_path text;
begin
  select * into v_issue from portal.issues where id = p_issue for update;
  if not found then raise exception 'forbidden' using errcode = '42501'; end if;

  select r.full_name into v_name from portal.tenancies t join portal.residents r on r.user_id = t.resident_id
  where t.id = v_issue.tenancy_id and t.resident_id = v_uid and t.ended_at is null;
  if found then v_kind := 'resident';
  else
    select m.display_name into v_name from portal.property_members m
    where m.property_id = v_issue.property_id and m.user_id = v_uid and m.revoked_at is null;
    if not found then raise exception 'forbidden' using errcode = '42501'; end if;
    v_kind := 'manager';
  end if;

  if p_client_id is null then raise exception 'client_id required'; end if;
  select m.id into v_msg from portal.messages m where m.issue_id = p_issue and m.client_id = p_client_id;
  if found then
    return query select v_msg, false, v_issue.responder, v_issue.version; return;
  end if;

  p_body := trim(coalesce(p_body, ''));
  p_paths := coalesce(p_paths, '{}');
  if p_body = '' and cardinality(p_paths) = 0 then raise exception 'empty message'; end if;
  if length(p_body) > 8000 or cardinality(p_paths) > 6 then raise exception 'message too large'; end if;

  if v_kind = 'manager' and (v_issue.responder <> 'manager' or v_issue.manager_id is null) then
    update portal.issues set responder = 'manager', manager_id = v_uid, waiting_since = null where id = p_issue;
    insert into portal.issue_events (issue_id, kind, actor_id, data)
    values (p_issue, 'takeover', v_uid, jsonb_build_object('via', 'reply'));
    insert into portal.messages (issue_id, author_kind, body)
    values (p_issue, 'system', v_name || ' is now handling this conversation.');
  end if;

  insert into portal.messages (issue_id, author_kind, author_id, author_name, body, client_id)
  values (p_issue, v_kind, v_uid, v_name, p_body, p_client_id) returning id into v_msg;

  foreach v_path in array p_paths loop
    -- Only objects this user uploaded into this issue's folder.
    if v_path !~ ('^' || p_issue::text || '/[^/]+$') or not exists (
      select 1 from storage.objects o
      where o.bucket_id = 'portal-attachments' and o.name = v_path and o.owner_id = v_uid::text)
    then raise exception 'invalid attachment'; end if;
    insert into portal.attachments (message_id, issue_id, path) values (v_msg, p_issue, v_path);
  end loop;

  if v_kind = 'resident' and v_issue.resolution = 'resolved' then
    insert into portal.issue_events (issue_id, kind, actor_id, data)
    values (p_issue, 'resolution', v_uid, jsonb_build_object('resolution', 'open', 'via', 'reply'));
  end if;

  update portal.issues i
  set version = i.version + 1, updated_at = now(),
      resolution = case when v_kind = 'resident' then 'open' else i.resolution end
  where i.id = p_issue;

  return query select v_msg, true, i.responder, i.version from portal.issues i where i.id = p_issue;
end $$;

create or replace function portal.set_resolution(p_issue uuid, p_resolution text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_property uuid;
begin
  select property_id into v_property from portal.issues where id = p_issue for update;
  if v_property is null or not portal.is_staff(v_property) then raise exception 'forbidden' using errcode = '42501'; end if;
  update portal.issues set resolution = p_resolution, version = version + 1, updated_at = now() where id = p_issue;
  insert into portal.issue_events (issue_id, kind, actor_id, data)
  values (p_issue, 'resolution', auth.uid(), jsonb_build_object('resolution', p_resolution));
end $$;
