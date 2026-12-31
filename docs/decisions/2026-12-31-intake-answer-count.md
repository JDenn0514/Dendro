# Each judging agent answers for every photo of its call

Date: 2026-12-31. Status: decided by the owner.

## Context

In the pilot of the photo intake (#83), one judge call held 3 photos. The agent opened all 3, and sent an answer for the first one only. The frozen schema (`pipeline/intake/schemas.mjs`) sets no count, so the tool took the answer. `intake collect` found the missing photos and voided the call. This happened two times, and the third and last attempt passed.

The schema is part of the frozen method of `2026-11-13-intake-method.md`. A change to what the agents get is the owner's to rule on.

## Decision

Each call of the reject pass and the judge pass gets the frozen schema with `minItems` and `maxItems` set to the number of its photos. The pipeline adds them when it builds the job.

## Consequences

- The frozen files stay byte for byte, and so do the brief, the models, the effort, the calls of 20, and the rules. There is no new eval. The answers keep the method name and the hash of the frozen schema.
- The agents of the eval did not have this rule.
- `intake collect` still checks each answer against the photos of its call.
- Not chosen: calls of equal size in place of a short last call, and no change.
