-- Owners can delete a property with everything in it. Returns the photo paths so the caller can
-- remove the stored files (storage objects can't be deleted from SQL).
create function portal.delete_property(p_property uuid) returns text[]
language plpgsql security definer set search_path = '' as $$
declare v_paths text[];
begin
  if not portal.is_owner(p_property) then raise exception 'forbidden' using errcode = '42501'; end if;
  select coalesce(array_agg(a.path), '{}') into v_paths
  from portal.attachments a join portal.issues i on i.id = a.issue_id where i.property_id = p_property;

  delete from portal.attachments a using portal.issues i where i.id = a.issue_id and i.property_id = p_property;
  delete from portal.messages m using portal.issues i where i.id = m.issue_id and i.property_id = p_property;
  delete from portal.issue_events e using portal.issues i where i.id = e.issue_id and i.property_id = p_property;
  delete from portal.issues where property_id = p_property;
  delete from portal.tenancies t using portal.units u where u.id = t.unit_id and u.property_id = p_property;
  -- Cascades to units, members, invitations and staff-only details.
  delete from portal.properties where id = p_property;
  return v_paths;
end $$;
revoke execute on function portal.delete_property(uuid) from public, anon;
grant execute on function portal.delete_property(uuid) to authenticated, service_role;
