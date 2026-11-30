-- Persist the issue and its opening message together. Serialize retries of the same send.
create function portal.start_chat(p_tenancy uuid, p_client_id uuid, p_body text)
returns table(issue_id uuid, inserted boolean, version integer)
language plpgsql security invoker set search_path = '' as $$
declare v_issue uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  select i.id into v_issue from portal.messages m join portal.issues i on i.id = m.issue_id
  where i.tenancy_id = p_tenancy and m.client_id = p_client_id and m.author_id = auth.uid();
  if found then
    return query select v_issue, false, i.version from portal.issues i where i.id = v_issue;
    return;
  end if;
  v_issue := portal.create_issue(p_tenancy, left(trim(p_body), 80));
  return query select v_issue, m.inserted, m.version
    from portal.post_message(v_issue, p_client_id, p_body) m;
end $$;
revoke all on function portal.start_chat(uuid, uuid, text) from public;
grant execute on function portal.start_chat(uuid, uuid, text) to authenticated;
