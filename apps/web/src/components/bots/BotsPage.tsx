import { Link, useNavigate } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import { isElectron } from "../../env";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { requestConfirmDialog } from "../../confirmDialog";
import { BotAvatar } from "./BotAvatar";
import { Button } from "../ui/button";
import { SidebarInset, SidebarTrigger } from "../ui/sidebar";
import { BotChoice, BotCreator } from "./BotCreator";
import { useNativeBots } from "./useNativeBots";

export interface BotsSearch {
  readonly cloud?: boolean;
  readonly create?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly botId?: string;
}

function BotRow({
  bot,
  environment,
  selected,
}: {
  bot: ScheduledTask;
  environment: EnvironmentPresentation;
  selected: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId } = environment;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const start = useAtomCommand(serverEnvironment.runScheduledTaskNow);
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask);
  const lock = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const act = async (action: "start" | "delete") => {
    if (lock.current || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      if (action === "delete") {
        const question = gt('Delete "{title}"?', { title: bot.title });
        if (
          !(
            (await requestConfirmDialog(question, { variant: "destructive" })) ??
            window.confirm(question)
          ) ||
          !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
        )
          return;
        const result = await remove({ environmentId, input: { id: bot.id } });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
          setError(String(squashAtomCommandFailure(result)));
        return;
      }
      const result = await start({ environmentId, input: { id: bot.id } });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) setError(String(squashAtomCommandFailure(result)));
        return;
      }
      const { threadId } = result.value.task;
      if (threadId)
        await navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
    } finally {
      lock.current = false;
      setPending(false);
    }
  };
  return (
    <li className="grid min-w-0 gap-2 border-b py-4" aria-current={selected ? "true" : undefined}>
      <h3 className="flex items-center gap-2 break-words font-semibold">
        <BotAvatar template={bot.botTemplate} />
        {bot.title}
      </h3>
      <p className="line-clamp-3 whitespace-pre-line break-words text-sm text-muted-foreground">
        {bot.prompt}
      </p>
      <div className="flex flex-wrap gap-2">
        {bot.threadId ? (
          <Button
            size="sm"
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId: bot.threadId }}
              />
            }
          >
            {gt("Open chat")}
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={
              pending || !canOperate || !!bot.blockedByPolicy || bot.schedule.type === "webhook"
            }
            onClick={() => void act("start")}
          >
            {gt("Start bot")}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          render={
            <Link to="/settings/scheduled-tasks" search={{ environmentId, taskId: bot.id }} />
          }
        >
          {gt("Settings")}
        </Button>
        {canOperate ? (
          <Button
            size="sm"
            variant="ghost-destructive"
            disabled={pending}
            onClick={() => void act("delete")}
          >
            {gt("Delete")}
          </Button>
        ) : null}
      </div>
      {bot.blockedByPolicy || error || bot.lastRunError ? (
        <p role="alert" className="text-sm text-destructive">
          {error || bot.blockedByPolicy || bot.lastRunError}
        </p>
      ) : null}
    </li>
  );
}

function NativeTeam({
  environment,
  search,
}: {
  environment: EnvironmentPresentation;
  search: BotsSearch;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const query = useNativeBots(environment);
  const canCreate = useEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope);
  const envSearch = { environmentId: environment.environmentId };
  if (!query.connected || !query.supported || !query.canRead)
    return (
      <p role="status">
        {!query.connected
          ? gt("Not connected")
          : !query.supported
            ? gt("Update this server to create native bots.")
            : gt("Access denied")}
      </p>
    );
  if (query.error)
    return (
      <p role="alert">
        {query.error}{" "}
        <Button size="sm" onClick={query.refresh}>
          {gt("Retry")}
        </Button>
      </p>
    );
  if (!query.data) return <p role="status">{gt("Loading…")}</p>;
  const selected = query.bots.find((b) => b.id === search.botId);
  const bots = selected ? [selected, ...query.bots.filter((b) => b !== selected)] : query.bots;
  return (
    <>
      <Button
        disabled={!canCreate}
        onClick={() => void navigate({ to: "/bots", search: { ...envSearch, create: true } })}
      >
        <PlusIcon />
        {gt("Create bot")}
      </Button>
      {bots.length ? (
        <ul>
          {bots.map((bot) => (
            <BotRow key={bot.id} bot={bot} environment={environment} selected={selected === bot} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{gt("No bots on this server yet.")}</p>
      )}
      {search.create && canCreate ? (
        <BotCreator
          cloud={false}
          bots={bots}
          environment={environment}
          onClose={() => void navigate({ to: "/bots", search: envSearch, replace: true })}
          onCreated={(botId) =>
            void navigate({ to: "/bots", search: { ...envSearch, botId }, replace: true })
          }
        />
      ) : null}
    </>
  );
}

export function BotsPage({ search }: { search: BotsSearch }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const environment = search.environmentId
    ? environments.find((e) => e.environmentId === search.environmentId)
    : environments[0];
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron}>
        <SidebarTrigger />
        <h1 className="text-sm font-semibold">{gt("Bots")}</h1>
      </WorkspacePageHeader>
      <main className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid max-w-3xl justify-items-start gap-5 px-5 py-8">
          <nav aria-label={gt("Bots")} className="flex flex-wrap gap-2">
            <Button
              variant={!search.cloud ? "default" : "outline"}
              render={
                <Link
                  to="/bots"
                  search={search.environmentId ? { environmentId: search.environmentId } : {}}
                  aria-current={!search.cloud ? "page" : undefined}
                />
              }
            >
              {gt("AlphaCode bots")}
            </Button>
            <Button
              variant={search.cloud ? "default" : "outline"}
              render={
                <Link
                  to="/bots"
                  search={{ cloud: true }}
                  aria-current={search.cloud ? "page" : undefined}
                />
              }
            >
              {gt("Devin Cloud")}
            </Button>
          </nav>
          {search.cloud ? (
            <>
              <p>
                {gt(
                  "Devin Cloud owns these bots. Finish creation in Devin; no local project or instructions are sent.",
                )}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button render={<Link to="/bots" search={{ cloud: true, create: true }} />}>
                  <PlusIcon />
                  {gt("Create bot")}
                </Button>
                <Button
                  variant="outline"
                  render={
                    <a href="https://app.devin.ai/bots" target="_blank" rel="noopener noreferrer" />
                  }
                >
                  {gt("Open Devin bots")}
                  <ArrowUpRightIcon />
                </Button>
              </div>
              {search.create ? (
                <BotCreator
                  cloud
                  bots={[]}
                  onClose={() =>
                    void navigate({ to: "/bots", search: { cloud: true }, replace: true })
                  }
                />
              ) : null}
            </>
          ) : (
            <>
              <BotChoice
                label={gt("Environment")}
                choices={environments.map((e) => ({ value: e.environmentId, label: e.label }))}
                value={environment?.environmentId ?? ""}
                onChange={(environmentId) =>
                  void navigate({
                    to: "/bots",
                    search: { environmentId: EnvironmentId.make(environmentId) },
                  })
                }
              />
              {environment ? (
                <NativeTeam
                  key={environment.environmentId}
                  environment={environment}
                  search={search}
                />
              ) : (
                <p>{gt("Not connected")}</p>
              )}
            </>
          )}
        </div>
      </main>
    </SidebarInset>
  );
}
