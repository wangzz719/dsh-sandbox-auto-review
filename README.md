# @local/dsh-sandbox-auto-review

Adds the Auto review model gate to a configured sandbox permission preset.
The shipped `@deepseek-ai/dsh-experimental-auto-review` preset `auto` is fixed
to `danger-full-access` + `ask`; this local plugin reviews calls under a
separate configured preset (default `sandbox-auto`) and keeps that preset's
file sandbox intact.

Behavior:

- Runs the same per-call reviewer policy as DSH Auto review for every
  supported tool call while the session's current preset matches `preset`.
- Reviewer denial follows the session approval policy: under `ask` it asks
  the user; under `never` it is final.
- Sandbox escalation approvals requested by an already reviewer-allowed call
  are auto-granted (`allowed-once`) so the sandbox remains the boundary and
  the reviewer replaces the human prompt for that escalation.
- `reviewProvider` and `reviewModel` optionally route reviewer requests to a
  separate provider/model instead of the session's current model; both must be
  set to take effect. This can avoid reviewer requests competing with the main
  conversation's prompt cache and let you use a cheaper/faster review model.
- `reviewCacheKey` defaults to `separate`, which sends reviewer requests with
  the derived session id `<sessionId>:auto-review` so providers keyed by
  session (for example TraeX `conversation_id`/sticky routing and pi-ai
  `prompt_cache_key`) isolate reviewer cache entries from the main conversation.
  Set `reviewCacheKey: session` to reuse the main session key, and customize the
  suffix with `reviewCacheKeySuffix` (default `:auto-review`).
- `maxReviewHistoryItems` (default 80) and `maxReviewHistoryChars` (default
  32000) cap the reviewer history's tool-call/tool-schema entries from the
  newest backwards. User messages are always kept to preserve instructions and
  restrictions, and the pending call plus its tool schema are always kept. Set
  either limit to `0` to disable that cap.
- On unload, sessions in the configured preset are migrated to
  `fallbackPreset` (default `workspace-write`) instead of losing the sandbox.
