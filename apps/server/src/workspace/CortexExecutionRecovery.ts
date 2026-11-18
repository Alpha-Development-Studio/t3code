import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";

// Any approval or in-flight attempt from a previous process epoch is void; observe that at startup
// instead of leaving a stale `running` row for the desktop client to trust.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* CortexExecutionStore.CortexExecutionStore;
    const now = yield* DateTime.now;
    const recovered = yield* store.recoverInterrupted(DateTime.formatIso(now));
    if (recovered > 0) {
      yield* Effect.logInfo("Cortex execution recovery marked interrupted attempts.", {
        recovered,
      });
    }
  }),
).pipe(
  Layer.provideMerge(
    CortexExecutionStore.layer.pipe(Layer.provide(CortexWorktreeVerification.layer)),
  ),
);
