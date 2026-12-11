import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

export function useNativeBots(environment: EnvironmentPresentation) {
  const environmentId = environment.environmentId;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const supported = environment.serverConfig?.environment.capabilities.nativeBots === true;
  const connected = environment.connection.phase === "connected";
  const query = useEnvironmentQuery(
    canRead && connected && supported
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
    useMessages(),
  );
  return {
    ...query,
    bots: query.data?.tasks.filter((task) => task.botTemplate !== undefined) ?? [],
    canRead,
    connected,
    supported,
  };
}
