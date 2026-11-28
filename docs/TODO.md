# Outstanding work

- Preserve branch IDs, nested follow-ups, and recapture flags when passing the existing interview from landlord chat to the generator. Verify that rewording a parent preserves its children after approval. [Generation handoff](../app/api/property-agent/route.ts#L264)
- Record the acceptance-check call under its actual model in generation usage telemetry. [Usage callback](../app/api/property-agent/route.ts#L275)
- Implement the jump-state solver, inner generation prompt caching, and automatic escalation after failed repairs. [Implementation plan](PLANNED-solver-and-cost.md)
