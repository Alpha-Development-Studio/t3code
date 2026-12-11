import {
  ActivityIcon,
  ArchiveRestoreIcon,
  BarChart3Icon,
  BookOpenIcon,
  BotIcon,
  BriefcaseBusinessIcon,
  BugIcon,
  ClipboardCheckIcon,
  FactoryIcon,
  GaugeIcon,
  HammerIcon,
  HeartPulseIcon,
  MapIcon,
  MessageCircleIcon,
  PanelsTopLeftIcon,
  Repeat2Icon,
  ScissorsIcon,
  SmartphoneIcon,
  TabletIcon,
  WrenchIcon,
} from "lucide-react";
import type { BotTemplate } from "./botTemplates";

const avatars = {
  scratch: BotIcon,
  devindash: PanelsTopLeftIcon,
  poke: MessageCircleIcon,
  "android-engineer": SmartphoneIcon,
  "ios-engineer": TabletIcon,
  "code-reaper": ScissorsIcon,
  "technical-writer": BookOpenIcon,
  "qa-engineer": BugIcon,
  "compliance-engineer": ClipboardCheckIcon,
  "data-analyst": BarChart3Icon,
  "chief-of-staff": BriefcaseBusinessIcon,
  "latency-optimizer": GaugeIcon,
  "software-factory": FactoryIcon,
  "product-engineer": HammerIcon,
  "anomaly-watcher": ActivityIcon,
  "code-health-engineer": HeartPulseIcon,
  "devin-coach": MapIcon,
  "migration-engineer": Repeat2Icon,
  "workflow-importer": ArchiveRestoreIcon,
  "internal-tools-engineer": WrenchIcon,
} satisfies Record<BotTemplate["id"], typeof BotIcon>;

export function BotAvatar({ template, large }: { template?: string | undefined; large?: boolean }) {
  const Icon =
    template && Object.hasOwn(avatars, template)
      ? avatars[template as keyof typeof avatars]
      : BotIcon;
  return (
    <span
      aria-hidden="true"
      className={
        large
          ? "grid size-14 place-items-center rounded-2xl bg-background text-primary shadow-sm"
          : "grid size-7 shrink-0 place-items-center rounded-md border bg-muted text-foreground"
      }
    >
      <Icon className={large ? "size-8" : "size-4"} />
    </span>
  );
}
