import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CortexDecisions from "./CortexDecisions.ts";

// A previous process may have committed an attempt or push without its card, or approved a push
// that never reached the remote. Reconcile those rows before the desktop client reads them.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const decisions = yield* CortexDecisions.CortexDecisions;
    const now = yield* DateTime.now;
    const recovered = yield* decisions
      .reconcile(DateTime.formatIso(now))
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Cortex decision recovery stopped.", { cause }).pipe(Effect.as(0)),
        ),
      );
    if (recovered > 0) {
      yield* Effect.logInfo("Cortex decision recovery repaired cards.", { recovered });
    }
  }),
);
