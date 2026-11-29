# Tenant portal implementation plan

Build a standalone product where a registered resident can report a problem in an embedded chat, get a useful next step, and reach a property manager. The first prototype is complete when a resident can send a photo, the assistant can ask a relevant follow-up, and either of two assigned managers can take over the conversation.

## Product boundary

- The repository is an npm-workspaces monorepo: `apps/screening` and `apps/portal` are separate Next.js apps with separate Vercel projects (rooted at their folders) on subdomains of one domain (`www.` and `portal.`). Shared Supabase clients, session cookie settings, and the product check live in `packages/supabase`. Neither app imports the other's code.
- One sign-in for every product: both apps use the same Supabase Auth users, and in production set the session cookie on the parent domain, so signing in to one signs in to both. Access per product is stored in `public.product_access` (checked by each app's middleware and by RLS); portal access is granted by accepting an invitation, screening access by screening signup.
- Use the existing database project with a portal-owned `portal` schema and private image bucket. Keep a single migration history in the repository's root `supabase/migrations`, which owns both the screening (`public`) and portal schemas. Neither app queries the other's tables.
- Develop against a local Supabase stack. Dev seed data loads only into the local database, never into the shared project.
- Keep screening applicants and registered residents as distinct data types. Create portal properties, tenancies, and manager assignments independently. Enrollment creates a portal record through invitation. A screening application or matching email never grants portal access.
- Treat login and authorization separately. A landlord may use the same credentials in both products. Product enrollment, property membership, and tenancy determine what each account can access.

## Build order

| Stage | What to build | Acceptance check |
| --- | --- | --- |
| **1. Establish identity and access** | Start a standalone app with a portal login. In a development environment, seed one property, one owner, two assigned managers, two residents, and an unrelated manager. Link residents to their unit through a tenancy. Enforce access on server requests and with database row policies. | An existing landlord signs in with their credentials. Each resident sees their property and their own reports. Both assigned managers can read those reports. The unrelated manager cannot retrieve them directly. |
| **2. Make one issue work end to end** | Build a resident property page with basic property details, a report button, and one chat thread per issue. Support text and private photo uploads. Build a shared manager inbox and named manager replies. Persist messages before generating responses and deduplicate retries. | A resident sends a photo from a phone. Either manager can reply. After refreshing, both sides see the same history. Another resident cannot open the image or thread. |
| **3. Add AI triage and takeover together** | Connect a configurable frontier model with image support. Send the current issue history, images, and landlord-approved property guidance. Let the assistant choose follow-up questions and record a short summary, urgency, and proposed next action. Implement the responder states below in the same milestone. | For a leak, the assistant gathers enough detail to suggest a suitable next step, such as a plumber. For an unclear report it flags the thread. Either manager can interrupt a pending AI reply and answer immediately. |
| **4. Replace seeded setup with onboarding** | Let the owner create a property, enter unit details, resident-facing information, assistant guidance, and urgent contact instructions. Add expiring invitations for residents and managers. Verify the recipient and make acceptance safe to retry. Support ending a tenancy or revoking a manager assignment. | An owner sets up a second property without developer help. An invited resident reaches the correct unit. Removing an assignment blocks subsequent requests for its threads and photos. |
| **5. Run a one-property pilot** | Notify assigned managers by email when staff attention is needed. Keep the issue in the staff queue until claimed, retry failed notifications, and expose unclaimed issues and their waiting time. Test the product boundary before admitting real residents. | Staff receive and claim a real escalation. A portal-only resident cannot use protected screening routes, actions, or database writes. Existing landlords and public screening applicants can still complete their usual flows. |

## Chat behavior for the prototype

- **Assistant responding.** Ask only questions that could change the next action. Use photos as supporting evidence. Offer low-risk troubleshooting when appropriate. Recommend professional help when warranted. A manager authorizes dispatch and spending.
- **Waiting for staff.** Enter this state when the assistant is unsure, the resident asks for a person, or generation fails. Save the reason and summary, flag the inbox, and show the resident that the issue is awaiting staff. Continue accepting resident updates. For an immediate hazard, surface urgent guidance and the configured contact promptly.
- **Manager responding.** Any assigned manager can select **Take over** in an open thread. Show their name to the resident and other managers. Keep AI replies paused until a manager explicitly returns the conversation to the assistant. Track resolution separately so claiming a thread never closes the issue.
- **Concurrent replies.** Save each takeover and increment the conversation version atomically. Publish a complete model reply only if its version is still current and the assistant still controls the thread. Test takeover during generation and simultaneous claims by two managers.

## Minimum portal records

| Records | Purpose |
| --- | --- |
| Property, property membership | Store portal property information and each owner's or manager's property-level permissions. Separate approved assistant guidance from private staff notes. |
| Resident, tenancy, invitation | Link a verified account to a resident profile and a time-bounded property/unit assignment. Bind invitations to the intended recipient and role. |
| Issue | Link the report to its tenancy. Track resolution, responder state, current manager, conversation version, summary, urgency, and recommended action. |
| Message, attachment, issue event | Preserve the ordered conversation, author identity, private image references, and timestamped handoffs. Apply issue access rules when serving images. |

**Pilot release gate.** Before creating portal-only accounts in the shared production identity system, enforce explicit screening access for existing and newly enrolled screening landlords. Test both products with a portal-only account. Review prototype conversations covering an active leak, an urgent hazard, an unclear photo, and a request for a human. Verify that each reaches an actionable next step and that an unanswered escalation stays visible to staff.
