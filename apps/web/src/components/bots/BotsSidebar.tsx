import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useState } from "react";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { Button } from "../ui/button";
import { useSidebar } from "../ui/sidebar";
import { useNativeBots } from "./useNativeBots";
import { BotAvatar } from "./BotAvatar";

function BotLinks({
  environment,
  close,
}: {
  environment: EnvironmentPresentation;
  close: () => void;
}) {
  const { bots, error } = useNativeBots(environment);
  if (error) return <p className="px-3 text-xs text-destructive">{error}</p>;
  return bots.map((bot) => (
    <Link
      key={bot.id}
      to={bot.threadId ? "/$environmentId/$threadId" : "/bots"}
      {...(bot.threadId
        ? { params: { environmentId: environment.environmentId, threadId: bot.threadId } }
        : { search: { environmentId: environment.environmentId, botId: bot.id } })}
      onClick={close}
      title={`${environment.label} · ${bot.title}`}
      className="flex min-h-11 items-center gap-2 rounded-md px-2 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <BotAvatar template={bot.botTemplate} />
      <span className="grid min-w-0 text-sm">
        <span className="truncate">{bot.title}</span>
        <span className="truncate text-xs text-muted-foreground">
          {bot.lastRunError ?? bot.prompt}
        </span>
      </span>
    </Link>
  ));
}

export function BotsSidebar() {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const { environments } = useEnvironments();
  const { isMobile, setOpenMobile } = useSidebar();
  const close = () => {
    if (isMobile) setOpenMobile(false);
  };
  return (
    <section className="px-2" aria-label={gt("Bots")}>
      <div className="flex items-center">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt("Bots")}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </Button>
        <Link
          to="/bots"
          onClick={close}
          className="min-w-0 flex-1 rounded px-1 py-2 text-sm font-medium focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt("Bots")}
        </Link>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt("Create bot")}
          render={<Link to="/bots" search={{ create: true }} onClick={close} />}
        >
          <PlusIcon />
        </Button>
      </div>
      {expanded
        ? environments.map((env) => (
            <BotLinks key={env.environmentId} environment={env} close={close} />
          ))
        : null}
    </section>
  );
}
