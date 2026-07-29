---
"eve": patch
---

Add experimental agent messaging behind `experimental.subagentPersistentSessions` in `agent.ts`: opted-in agents keep delegated children available after they answer and can send follow-up messages in the same child session via the `agentId` tool parameter, discoverable from the `<agents>` context block. Without the opt-in, children keep running as one-shot tasks. Independent of the flag: `POST /eve/v1/session/:sessionId` against a dead session now returns `404 SESSION_NOT_RESUMABLE` instead of silently starting a new session, and delegated child terminal model failures now surface as error tool results.
