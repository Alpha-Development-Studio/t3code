import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as CortexDecisions from "./CortexDecisions.ts";

const snapshot = {
  decisions: [],
  attention: 0,
  policy: { autoApproveRisk: "none", commandAllowlist: [] },
} as const;

const unused = (operation: string) => Effect.die(`CortexDecisions.${operation} is not used here.`);

/** Stands in for decision storage in tests that only need the attempt integration. */
export const layerWith = (overrides: Partial<CortexDecisions.CortexDecisions["Service"]> = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      return Layer.mock(CortexDecisions.CortexDecisions)({
        list: () => Effect.succeed(snapshot),
        subscribe: () => Stream.make(snapshot),
        createAttemptDecision: () => Effect.succeed(null),
        findPendingForAttempt: () => Effect.succeed(null),
        createLandingDecision: () => Effect.succeed(null),
        findLatestLandingForAttempt: () => Effect.succeed(null),
        resolve: () => unused("resolve"),
        editCommand: () => unused("editCommand"),
        updatePolicy: ({ policy }) => Effect.succeed(policy),
        requestPush: () => unused("requestPush"),
        reconcile: () => Effect.succeed(0),
        changes,
        ...overrides,
      });
    }),
  );

export const layer = layerWith();
