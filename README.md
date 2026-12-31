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
- On unload, sessions in the configured preset are migrated to
  `fallbackPreset` (default `workspace-write`) instead of losing the sandbox.

## Review usage

Run `/review-usage` in a session with the DSH command service. This reads local
counters without calling a model. `routes` groups completed review attempts by
provider and model. `recent` shows the last 10 in completion order, including
the submission sequence, model outcome (`allow`, `deny`, or `failed`), elapsed
milliseconds, retained history size and whether any tool calls were trimmed.
The outcome is the reviewer's, not the user's final approval decision.

- `usageSamples` counts calls with reported input and output. Each token total
  sums only reported values. Missing counters are `null` in samples and absent
  from totals if never reported.
- Read `cacheCoverage` (`cacheSamples / calls`) before `cacheHitRate`. Both
  are fractions. The hit rate is total cache reads divided by total prompt
  tokens **on eligible calls only**, or `null` if none qualify. A call needs
  an explicit read count and a consistent, positive prompt size: uncached
  input + cache reads + cache writes, or exact total minus output when writes
  are unavailable. An adapter that omits zero reads can bias this rate upward.

Counters live in memory for the current session object and reset on plugin
reload or session reconstruction. The command result can appear in DSH session
history. `logReviewUsage: true` also writes one numeric/route summary per
attempt to the host logger (default `false`). Neither output includes prompts,
tool arguments, decision reasons or session IDs.

## Review context and history

- `compactReviewContext: true` (default) uses compact JSON and omits only
  text-only messages attributed to `skill-catalog`. User and parent instructions,
  project constraints, checkpoints and runtime context are retained. Set it to
  `false` to include the catalog and use indented JSON.
- `maxReviewHistoryItems` (80) and `maxReviewHistoryChars` (32000) limit tool
  calls and their known schemas, measured in entries and compact JSON UTF-16
  code units respectively. Set either to `0` to disable that limit. The pending
  call and its schema always survive, even if they alone exceed the limits.
- `reviewHistoryRetainPercent` (integer 1–100, default 75) controls how far
  the window shrinks when a limit is exceeded. For example, crossing 80 items
  trims to at most 60 so subsequent calls can append. A schema counts once per
  definition run and appears before its first retained use. Item limits below
  8 slide without extra headroom. Set the percentage to `100` to evict only
  what is needed. Smaller windows may omit historical evidence sooner.
