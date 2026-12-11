import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, CommandId, type ScheduledTask } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { type EnvironmentPresentation } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { botTemplates, cloudCreationUrl, type BotTemplate } from "./botTemplates";
import { BotAvatar } from "./BotAvatar";

export function BotChoice({
  label,
  choices,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  choices: ReadonlyArray<{ value: string; label: string }>;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="grid min-w-0 gap-1 text-sm font-medium">
      {label}
      <Select
        items={choices}
        value={value || null}
        disabled={disabled || !choices.length}
        onValueChange={(next) => next !== null && onChange(next)}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {choices.map((entry) => (
            <SelectItem key={entry.value} value={entry.value}>
              {entry.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </label>
  );
}

function NativeForm({
  template,
  environment,
  pending,
  setPending,
  onCreated,
}: {
  template: BotTemplate;
  environment: EnvironmentPresentation;
  pending: boolean;
  setPending: (value: boolean) => void;
  onCreated: (id: string) => void;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const projects = useProjects().filter(
    (p) => p.environmentId === environmentId && p.archivedAt == null,
  );
  const [projectKey, setProject] = useState<string>(projects[0]?.id ?? "");
  const project = projectKey ? projects.find((p) => p.id === projectKey) : projects[0];
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const settings = useEnvironmentSettings(environmentId);
  const models = providerInstanceEntriesFor(
    providers ?? EMPTY_SERVER_PROVIDERS,
    settings,
    project?.id ?? null,
  )
    .filter(
      (p) =>
        p.enabled &&
        p.installed &&
        p.isAvailable &&
        p.status !== "error" &&
        p.snapshot.auth.status !== "unauthenticated",
    )
    .flatMap((p) =>
      p.models.map((model) => ({
        value: JSON.stringify([p.instanceId, model.slug]),
        label: `${p.displayName} · ${model.name}`,
        selection: { instanceId: p.instanceId, model: model.slug },
      })),
    );
  const [modelKey, setModel] = useState("");
  const model = modelKey
    ? models.find((m) => m.value === modelKey)
    : (models.find(
        (m) =>
          m.selection.instanceId === project?.defaultModelSelection?.instanceId &&
          m.selection.model === project.defaultModelSelection.model,
      ) ?? models[0]);
  const [name, setName] = useState<string>(template.id === "scratch" ? "" : template.name);
  const [goal, setGoal] = useState<string>(template.instructions);
  const [error, setError] = useState("");
  const [commandId] = useState(() => CommandId.make(randomUUID()));
  const locked = useRef(false);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const save = useAtomCommand(serverEnvironment.upsertScheduledTask);
  const ready =
    project &&
    model &&
    name.trim() &&
    goal.trim() &&
    canOperate &&
    environment.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.nativeBots;
  const submit = async () => {
    if (
      !ready ||
      !project ||
      !model ||
      locked.current ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    locked.current = true;
    setPending(true);
    setError("");
    try {
      const result = await save({
        environmentId,
        input: {
          commandId,
          botTemplate: template.id,
          title: name.trim(),
          prompt: goal.trim(),
          projectId: project.id,
          modelSelection: model.selection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
          threadMode: "continue",
          enabled: false,
          schedule: { type: "interval", everyMs: 86_400_000 },
          creationSource: "web",
        },
      });
      if (result._tag === "Success") onCreated(result.value.task.id);
      else if (!isAtomCommandInterrupted(result))
        setError(String(squashAtomCommandFailure(result)));
    } finally {
      locked.current = false;
      setPending(false);
    }
  };
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="grid gap-1 text-sm font-medium">
        {gt("Name")}
        <Input required maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="grid gap-1 text-sm font-medium">
        {gt("Instructions")}
        <Textarea
          required
          rows={5}
          maxLength={16000}
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
        />
      </label>
      <BotChoice
        label={gt("Project")}
        choices={projects.map((p) => ({ value: p.id, label: p.title }))}
        value={project?.id ?? ""}
        onChange={(v) => {
          setProject(v);
          setModel("");
        }}
      />
      <BotChoice
        label={gt("Model")}
        choices={models}
        value={model?.value ?? ""}
        onChange={setModel}
      />
      {!projects.length ? (
        <p>{gt("No projects in this workspace")}</p>
      ) : !models.length ? (
        <p>{gt("No models found")}</p>
      ) : null}
      <p className="text-sm text-muted-foreground">
        {gt(
          "Creating a bot saves its instructions. It runs only when you start it or enable a schedule.",
        )}
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={pending || !ready}>
        {gt("Create bot")}
      </Button>
    </form>
  );
}

export function BotCreator({
  cloud,
  environment,
  bots,
  onClose,
  onCreated,
}: {
  bots: readonly ScheduledTask[];
  onClose: () => void;
} & (
  | { cloud: true; environment?: never; onCreated?: never }
  | { cloud: false; environment: EnvironmentPresentation; onCreated: (id: string) => void }
)) {
  const gt = useGT();
  const [selection, setTemplate] = useState<BotTemplate>(botTemplates[0]);
  const [query, setQuery] = useState("");
  const [configure, setConfigure] = useState(false);
  const [pending, setPending] = useState(false);
  const displayName = (item: BotTemplate) =>
    item.id === "scratch" ? gt("Start from scratch") : item.name;
  const filtered = botTemplates.filter((item) =>
    `${displayName(item)} ${item.instructions}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  );
  const template = filtered.includes(selection) ? selection : (filtered[0] ?? selection);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{configure ? displayName(template) : gt("What's your goal?")}</DialogTitle>
          <DialogDescription>
            {cloud
              ? gt(
                  "Devin Cloud owns these bots. Finish creation in Devin; no local project or instructions are sent.",
                )
              : environment?.label}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {configure && environment && !cloud ? (
            <>
              <Button variant="ghost" disabled={pending} onClick={() => setConfigure(false)}>
                {gt("Back")}
              </Button>
              <NativeForm
                template={template}
                environment={environment}
                pending={pending}
                setPending={setPending}
                onCreated={onCreated}
              />
            </>
          ) : (
            <>
              <Input
                type="search"
                aria-label={gt("Search templates")}
                placeholder={gt("Search templates")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <fieldset className="max-h-64 min-w-0 overflow-y-auto rounded-lg border p-1">
                  <legend className="sr-only">{gt("Templates")}</legend>
                  {filtered.map((item) => (
                    <label
                      key={item.id}
                      className="flex min-h-10 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm has-checked:bg-accent focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring"
                    >
                      <input
                        type="radio"
                        name="bot-template"
                        checked={item === template}
                        onChange={() => setTemplate(item)}
                      />
                      <BotAvatar template={item.id} />
                      <span className="min-w-0 flex-1">{displayName(item)}</span>
                      {!cloud && bots.some((bot) => bot.botTemplate === item.id) ? (
                        <span className="text-xs text-muted-foreground">{gt("On your team")}</span>
                      ) : null}
                    </label>
                  ))}
                  {!filtered.length ? <p className="p-2">{gt("No results found.")}</p> : null}
                </fieldset>
                {filtered.length ? (
                  <div className="flex min-w-0 flex-col justify-center gap-2 rounded-lg bg-muted p-4">
                    <BotAvatar template={template.id} large />
                    <strong>{displayName(template)}</strong>
                    <p className="text-sm">
                      {cloud && template.cloud === null
                        ? gt("Choose this template from your organization's library in Devin.")
                        : template.instructions ||
                          gt("Give this bot a name and an outcome to own.")}
                    </p>
                  </div>
                ) : null}
              </div>
              {cloud && filtered.length ? (
                <Button
                  render={
                    <a
                      href={cloudCreationUrl(template)}
                      target="_blank"
                      rel="noopener noreferrer"
                    />
                  }
                >
                  {gt("Continue in Devin")}
                  <ArrowUpRightIcon />
                </Button>
              ) : !cloud ? (
                <Button disabled={!filtered.length} onClick={() => setConfigure(true)}>
                  {gt("Continue")}
                </Button>
              ) : null}
            </>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
