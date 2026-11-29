-- Portal access + concurrency checks against the local seeded DB. Rolls back everything.
-- Run: docker exec -i supabase_db_smart-tenant-screening psql -U postgres -v ON_ERROR_STOP=1 -q < portal/tests/db.sql
begin;

create function pg_temp.act(p_uid text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.check(ok boolean, what text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', what; end if; raise notice 'ok: %', what; end $$;
create function pg_temp.fails(p_sql text, what text) returns void language plpgsql as $$
begin
  begin execute p_sql; exception when others then raise notice 'ok: % (%)', what, sqlerrm; return; end;
  raise exception 'FAIL: expected error: %', what;
end $$;
grant execute on all functions in schema pg_temp to authenticated, anon, service_role;

create temp table t (k text primary key, v text);
grant all on t to authenticated, service_role;

-- Ids: owner a1, managers a2 (Manager 1) a3 (Manager 2), unrelated owner a4, residents b1 (1A) b2 (2B).
-- Rita reports an issue; retrying the same client_id does not duplicate it.
select pg_temp.act('00000000-0000-0000-0000-0000000000b1');
set local role authenticated;
select pg_temp.check((select count(*) from portal.properties) = 1, 'resident sees only her property');
select pg_temp.check((select count(*) from portal.property_staff) = 0, 'resident cannot read guidance or staff notes');
insert into t select 'issue', portal.create_issue('00000000-0000-0000-0000-00000000e001', 'Leak under sink');
select pg_temp.check((select inserted from portal.post_message((select v::uuid from t where k = 'issue'),
  '11111111-1111-1111-1111-111111111111', 'Water dripping under the kitchen sink')), 'first post inserted');
select pg_temp.check((select not inserted from portal.post_message((select v::uuid from t where k = 'issue'),
  '11111111-1111-1111-1111-111111111111', 'Water dripping under the kitchen sink')), 'retry deduplicated');
select pg_temp.check((select count(*) from portal.messages) = 1, 'one message stored');
select pg_temp.check(portal.can_access_issue_path((select v from t where k = 'issue') || '/photo.jpg'), 'resident may upload to own issue');
select pg_temp.fails(format($q$select portal.post_message(%L, gen_random_uuid(), 'x', array[%L])$q$,
  (select v from t where k = 'issue'), (select v from t where k = 'issue') || '/not-uploaded.jpg'), 'cannot attach an object she did not upload');
reset role;

-- Ray: another resident of the same property.
select pg_temp.act('00000000-0000-0000-0000-0000000000b2');
set local role authenticated;
select pg_temp.check((select count(*) from portal.issues) = 0, 'other resident cannot see the issue');
select pg_temp.check(not portal.can_access_issue_path((select v from t where k = 'issue') || '/photo.jpg'), 'other resident cannot reach its images');
select pg_temp.fails(format($q$select portal.post_message(%L, gen_random_uuid(), 'hi')$q$, (select v from t where k = 'issue')), 'other resident cannot post');
select pg_temp.fails($q$select portal.create_issue('00000000-0000-0000-0000-00000000e001', 'x')$q$, 'cannot open an issue on another tenancy');
reset role;

-- Olive: manager of an unrelated property.
select pg_temp.act('00000000-0000-0000-0000-0000000000a4');
set local role authenticated;
select pg_temp.check((select count(*) from portal.issues) = 0, 'unrelated manager cannot see the issue');
select pg_temp.check((select count(*) from portal.messages) = 0, 'unrelated manager cannot see messages');
select pg_temp.fails(format($q$select portal.take_over(%L)$q$, (select v from t where k = 'issue')), 'unrelated manager cannot take over');
reset role;

-- Both assigned managers can read it.
select pg_temp.act('00000000-0000-0000-0000-0000000000a3');
set local role authenticated;
select pg_temp.check((select count(*) from portal.issues) = 1, 'Sam sees the issue');
select pg_temp.check((select count(*) from portal.property_staff) = 1, 'staff read guidance');
reset role;

-- Takeover during generation: the assistant started at version v, then Alex took over.
insert into t select 'v', version::text from portal.issues where id = (select v::uuid from t where k = 'issue');
select pg_temp.act('00000000-0000-0000-0000-0000000000a2');
set local role authenticated;
select pg_temp.check((select ok from portal.take_over((select v::uuid from t where k = 'issue'))), 'Alex takes over');
select pg_temp.fails(format($q$select portal.publish_assistant_turn(%L, 0, 'x', null, null, null, false, null)$q$,
  (select v from t where k = 'issue')), 'managers cannot call the publish function');
reset role;
set local role service_role;
select pg_temp.check(not portal.publish_assistant_turn((select v::uuid from t where k = 'issue'), (select v::int from t where k = 'v'),
  'Stale reply', null, null, null, false, null), 'stale assistant reply discarded');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000a3');
set local role authenticated;
select pg_temp.check((select not ok and manager_name = 'Manager 1' from portal.take_over((select v::uuid from t where k = 'issue'))),
  'second claim loses and names the holder');
reset role;
select pg_temp.check((select count(*) from portal.messages where author_kind = 'assistant') = 0, 'no assistant message published');

-- Back to the assistant: a current-version turn publishes and can escalate.
select pg_temp.act('00000000-0000-0000-0000-0000000000a2');
set local role authenticated;
select portal.return_to_assistant((select v::uuid from t where k = 'issue'));
reset role;
set local role service_role;
select pg_temp.check(portal.publish_assistant_turn((select v::uuid from t where k = 'issue'),
  (select version from portal.issues where id = (select v::uuid from t where k = 'issue')),
  'Please send a photo of the pipe.', 'Leak under sink', 'high', 'Book plumber', true, 'unsure'), 'current reply published');
reset role;
select pg_temp.check((select responder = 'waiting_staff' and urgency = 'high' from portal.issues
  where id = (select v::uuid from t where k = 'issue')), 'escalation recorded');

-- Private notes are per issue and staff-only; costs are owner-only.
select pg_temp.act('00000000-0000-0000-0000-0000000000a2');
set local role authenticated;
select portal.add_issue_note((select v::uuid from t where k = 'issue'), 'Approve quotes over $500 by phone');
select pg_temp.check((select count(*) from portal.issue_notes) = 1, 'manager adds and reads a private note');
select pg_temp.check((select count(*) from portal.ai_usage) = 0, 'managers cannot see costs');
reset role;
insert into portal.ai_usage (property_id, issue_id, model, input_tokens, output_tokens, cost_usd)
values ('00000000-0000-0000-0000-00000000c001', (select v::uuid from t where k = 'issue'), 'gpt-6.2-sol', 1000, 100, 0.003);
select pg_temp.act('00000000-0000-0000-0000-0000000000b1');
set local role authenticated;
select pg_temp.check((select count(*) from portal.issue_notes) = 0, 'resident cannot read private notes');
select pg_temp.fails(format($q$select portal.add_issue_note(%L, 'x')$q$, (select v from t where k = 'issue')), 'resident cannot add a private note');
select pg_temp.check((select count(*) from portal.ai_usage) = 0, 'resident cannot see costs');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000a4');
set local role authenticated;
select pg_temp.fails(format($q$select portal.add_issue_note(%L, 'x')$q$, (select v from t where k = 'issue')), 'unrelated manager cannot add a note');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000a1');
set local role authenticated;
select pg_temp.check((select count(*) from portal.ai_usage) = 1, 'owner sees costs');
reset role;

-- Invitations: bound to the recipient email, retry-safe, expiring.
insert into auth.users (instance_id, id, aud, role, email, email_confirmed_at, confirmation_token, recovery_token, email_change_token_new, email_change)
values ('00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-0000000000b3', 'authenticated', 'authenticated',
        'nina@example.com', now(), '', '', '', '');
select pg_temp.act('00000000-0000-0000-0000-0000000000a2');
set local role authenticated;
select pg_temp.fails($q$select portal.create_invitation('00000000-0000-0000-0000-00000000c001', 'resident', 'x@example.com', '00000000-0000-0000-0000-00000000d001', 'X')$q$,
  'managers cannot invite');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000a1');
set local role authenticated;
insert into t select 'tok', portal.create_invitation('00000000-0000-0000-0000-00000000c001', 'resident', 'Nina@Example.com',
  '00000000-0000-0000-0000-00000000d002', 'Nina');
select pg_temp.fails($q$select portal.create_invitation('00000000-0000-0000-0000-00000000c001', 'resident', 'y@example.com', '00000000-0000-0000-0000-00000000d003', 'Y')$q$,
  'cannot invite into another property''s unit');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000b2');
set local role authenticated;
select pg_temp.fails(format($q$select portal.accept_invitation(%L, 'Ray')$q$, (select v from t where k = 'tok')), 'wrong recipient rejected');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000b3');
set local role authenticated;
select pg_temp.fails($q$select portal.create_property('Mine', 'Nina')$q$, 'no portal access: cannot create a property');
select pg_temp.check((select role = 'resident' from portal.accept_invitation((select v from t where k = 'tok'), 'Nina')), 'invitee accepts');
select pg_temp.check((select role = 'resident' from portal.accept_invitation((select v from t where k = 'tok'), 'Nina')), 'accept retry is a no-op');
select pg_temp.check((select count(*) from portal.tenancies) = 1, 'invitee has exactly one tenancy');
select pg_temp.check(public.has_product('portal'), 'accepting grants portal access');
select pg_temp.check(not public.has_product('screening'), 'invitee gets no screening access');
select pg_temp.check((select label from portal.units) = '2B', 'invitee reaches the correct unit');
reset role;
update portal.invitations set accepted_by = null, accepted_at = null, expires_at = now() - interval '1 minute';
select pg_temp.act('00000000-0000-0000-0000-0000000000b3');
set local role authenticated;
select pg_temp.fails(format($q$select portal.accept_invitation(%L, 'Nina')$q$, (select v from t where k = 'tok')), 'expired invitation rejected');
reset role;

-- Revocation blocks subsequent reads of threads and photos.
select pg_temp.act('00000000-0000-0000-0000-0000000000a1');
set local role authenticated;
select portal.revoke_member('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000a3');
select portal.end_tenancy('00000000-0000-0000-0000-00000000e001');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000a3');
set local role authenticated;
select pg_temp.check((select count(*) from portal.issues) = 0, 'revoked manager loses the thread');
select pg_temp.check(not portal.can_access_issue_path((select v from t where k = 'issue') || '/photo.jpg'), 'revoked manager loses photos');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000b1');
set local role authenticated;
select pg_temp.check((select count(*) from portal.issues) = 0, 'ended tenancy loses the thread');
reset role;

-- Deleting a property: managers can't, the owner can, and it takes the issues with it.
select pg_temp.act('00000000-0000-0000-0000-0000000000a2');
set local role authenticated;
select pg_temp.fails($q$select portal.delete_property('00000000-0000-0000-0000-00000000c001')$q$, 'managers cannot delete a property');
reset role;
select pg_temp.act('00000000-0000-0000-0000-0000000000a1');
set local role authenticated;
select portal.delete_property('00000000-0000-0000-0000-00000000c001');
select pg_temp.check((select count(*) from portal.properties where id = '00000000-0000-0000-0000-00000000c001') = 0, 'owner deletes the property');
reset role;
select pg_temp.check((select count(*) from portal.issues where property_id = '00000000-0000-0000-0000-00000000c001') = 0, 'its issues are gone');

set local role anon;
select pg_temp.fails('select * from portal.issues', 'anon has no access');
reset role;

rollback;
