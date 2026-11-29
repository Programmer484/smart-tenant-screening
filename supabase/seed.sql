-- Local dev only (supabase db reset). Never pushed to the shared project.
-- Every account's password is "tefi".

insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change)
select '00000000-0000-0000-0000-000000000000', u.id::uuid, 'authenticated', 'authenticated', u.email,
  extensions.crypt('tefi', extensions.gen_salt('bf')), now(),
  '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''
from (values
  ('00000000-0000-0000-0000-0000000000a1', 'owner@example.com'),   -- owner (also uses screening)
  ('00000000-0000-0000-0000-0000000000a2', 'manager1@example.com'),       -- assigned manager
  ('00000000-0000-0000-0000-0000000000a3', 'manager2@example.com'),        -- assigned manager
  ('00000000-0000-0000-0000-0000000000a4', 'owner2@example.com'),      -- unrelated manager (other property)
  ('00000000-0000-0000-0000-0000000000b1', 'resident1a@example.com'),       -- resident, unit 1A
  ('00000000-0000-0000-0000-0000000000b2', 'resident2b@example.com')         -- resident, unit 2B
) as u(id, email);

insert into auth.identities (id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at)
select gen_random_uuid(), id, id::text, 'email', jsonb_build_object('sub', id::text, 'email', email, 'email_verified', true),
  now(), now(), now()
from auth.users;

-- The landlord already uses screening.
insert into public.properties (user_id, title, slug) values
  ('00000000-0000-0000-0000-0000000000a1', 'Screening listing', 'seed-screening-listing');

insert into portal.properties (id, name, address, resident_info, urgent_contact, created_by) values
  ('00000000-0000-0000-0000-00000000c001', 'Maple House', '12 Maple St',
   'Bins go out Tuesday night. Laundry room is in the basement, open 7am–10pm.',
   'Emergency maintenance line: 555-0100 (24/7). For fire, gas or immediate danger call 911 first.',
   '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-00000000c002', 'Elm Court', '40 Elm Ave', '', '',
   '00000000-0000-0000-0000-0000000000a4');

insert into portal.property_staff (property_id, assistant_guidance) values
  ('00000000-0000-0000-0000-00000000c001',
   'Residents may do themselves:
- Reset a tripped breaker or an outlet with TEST/RESET buttons
- Replace light bulbs, and thermostat or smoke alarm batteries
- Close the shutoff valve under a sink or toilet to stop a leak

Where things are:
- Breaker panel: hallway closet of each unit
- Water shutoffs: under each kitchen sink; main shutoff in the basement next to the laundry room
- Water heater: kitchen closet; residents should not touch it

Preferred trades (staff book them):
- Plumber: Rapid Plumbing

Staff approve all visits and spending. Never promise a visit time or a payment.'),
  ('00000000-0000-0000-0000-00000000c002', '');

insert into portal.units (id, property_id, label) values
  ('00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-00000000c001', '1A'),
  ('00000000-0000-0000-0000-00000000d002', '00000000-0000-0000-0000-00000000c001', '2B'),
  ('00000000-0000-0000-0000-00000000d003', '00000000-0000-0000-0000-00000000c002', '101');

insert into portal.property_members (property_id, user_id, role, display_name) values
  ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000a1', 'owner', 'Owner'),
  ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000a2', 'manager', 'Manager 1'),
  ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000a3', 'manager', 'Manager 2'),
  ('00000000-0000-0000-0000-00000000c002', '00000000-0000-0000-0000-0000000000a4', 'owner', 'Owner 2');

insert into portal.residents (user_id, full_name) values
  ('00000000-0000-0000-0000-0000000000b1', 'Resident 1A'),
  ('00000000-0000-0000-0000-0000000000b2', 'Resident 2B');

insert into portal.tenancies (id, resident_id, unit_id) values
  ('00000000-0000-0000-0000-00000000e001', '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000d001'),
  ('00000000-0000-0000-0000-00000000e002', '00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-00000000d002');

-- Product access: the landlord uses both products; everyone else is portal-only.
insert into public.product_access (user_id, product)
select id, 'portal' from auth.users
union all select '00000000-0000-0000-0000-0000000000a1', 'screening';
