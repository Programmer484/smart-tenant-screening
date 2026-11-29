# Supabase Workflow

This project is configured to use a cloud-first database workflow, bypassing local docker containers/Supabase containers.

## Project Details

- **Remote Project Ref**: `tiouqtitohqjcpfmjodj`
- **Supabase URL**: `https://tiouqtitohqjcpfmjodj.supabase.co`

## Key Commands

- **Link project**: `npx supabase link --project-ref tiouqtitohqjcpfmjodj` (Already completed)
- **Check migration status**: `npx --yes supabase@3.4.0 migration list --remote`
- **Push migrations to cloud**: `npm run db:push`

## Migration History

To keep the development history clean, all migrations have been consolidated into a single initial schema migration:
- `supabase/migrations/20260517000000_initial_schema.sql`

The remote database migrations tracking history has been repaired (`npx supabase migration repair`) to reflect only this single applied migration, aligning the cloud and local state perfectly.
