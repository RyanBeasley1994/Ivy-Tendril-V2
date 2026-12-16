import {
  Activity,
  Download,
  Bell,
  Bot,
  Cog,
  Cpu,
  Feather,
  Folder,
  FileText,
  Plus,
  FolderGit2,
  GitBranch,
  KeyRound,
  Lock,
  Send,
  Sun,
  Wand,
} from "lucide-react";
import type { SidebarListRowIcon } from "@ivy-interactive/components/ui";
import type { ProjectEntry } from "./projectConfig";
import type { TFunction } from "../../i18n";

/**
 * `Apps/Settings/SettingsApp.cs`'s section tags, verbatim. They are also the suffix an `activeNav`
 * of `settings:<tag>` carries, so a deep link and V1's `SettingsAppArgs.Section` spell a section the
 * same way.
 */
export const SettingsTag = {
  CodingAgent: "coding-agent",
  Plans: "plans",
  Appearance: "appearance",
  Projects: "projects",
  Vault: "vault",
  Promptwares: "promptwares",
  Levels: "levels",
  Git: "git",
  Notifications: "notifications",
  Security: "security",
  /** V1 keeps a separate tag that selects the same row and the same view as `security`. */
  Tunnel: "tunnel",
  Advanced: "advanced",
  /** Which agent and model each role runs on, the rate-limit fallbacks and the model catalogue. */
  Models: "models",
  Telegram: "telegram",
  ApiKeys: "api-keys",
  /** The daemon itself: its connection, its service and its config file. */
  System: "system",
  Updates: "updates",
} as const;

export type SettingsTagValue = (typeof SettingsTag)[keyof typeof SettingsTag];

/** `selected.Set($"project:{i}")`: a project row's tag is its index in `config.Settings.Projects`. */
export const PROJECT_TAG_PREFIX = "project:";

export const projectTag = (index: number): string => `${PROJECT_TAG_PREFIX}${index}`;

/**
 * The index a `project:<n>` tag names, or `null` for anything else. V1 parses the same suffix with
 * `int.TryParse` and falls back to the first project when it does not resolve.
 */
export const projectIndexOf = (tag: string): number | null => {
  if (!tag.startsWith(PROJECT_TAG_PREFIX)) return null;
  const parsed = Number.parseInt(tag.slice(PROJECT_TAG_PREFIX.length), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
};

export const ADD_PROJECT = "add-project";
export const EDIT_CONFIG = "config.yaml";

export interface Destination {
  tag: string;
  label: string;
  icon: SidebarListRowIcon;
  color?: string;
}

export interface SettingsGroup extends Destination {
  items: Destination[];
}

/** Keep stable destination tags even when a group moves or changes its translated name. */
export function settingsGroups(
  isBeta: boolean,
  projects: Pick<ProjectEntry, "name" | "color">[],
  t: TFunction<"settings">,
): SettingsGroup[] {
  const appearance = { tag: SettingsTag.Appearance, label: t("sections.appearance"), icon: Sun };
  return [
    { ...appearance, items: [appearance] },
    {
      tag: "agents",
      label: t("groups.agents"),
      icon: Bot,
      items: [
        { tag: SettingsTag.CodingAgent, label: t("sections.codingAgent"), icon: Bot },
        { tag: SettingsTag.Models, label: t("sections.models"), icon: Cpu },
        { tag: SettingsTag.Promptwares, label: t("sections.promptwares"), icon: Wand },
      ],
    },
    {
      tag: SettingsTag.Projects,
      label: t("sections.projects"),
      icon: Folder,
      items: [
        ...projects.map(({ name, color }, index) => ({
          tag: projectTag(index),
          label: name,
          icon: Folder,
          color: color.trim() || "Slate",
        })),
        { tag: ADD_PROJECT, label: t("nav.addProject"), icon: Plus },
      ],
    },
    {
      tag: "workflow",
      label: t("groups.workflow"),
      icon: GitBranch,
      items: [
        { tag: SettingsTag.Plans, label: t("sections.plans"), icon: Feather },
        { tag: SettingsTag.Git, label: t("sections.git"), icon: GitBranch },
        ...(isBeta
          ? [{ tag: SettingsTag.Vault, label: t("sections.vault"), icon: FolderGit2 }]
          : []),
      ],
    },
    {
      tag: "alerts",
      label: t("sections.notifications"),
      icon: Bell,
      items: [
        { tag: SettingsTag.Notifications, label: t("notifications.title"), icon: Bell },
        { tag: SettingsTag.Telegram, label: t("sections.telegram"), icon: Send },
      ],
    },
    {
      tag: "advanced-tools",
      label: t("groups.advanced"),
      icon: Cog,
      items: [
        { tag: SettingsTag.Advanced, label: t("sections.advanced"), icon: Cog },
        { tag: SettingsTag.Security, label: t("sections.security"), icon: Lock },
        { tag: SettingsTag.ApiKeys, label: t("sections.apiKeys"), icon: KeyRound },
        { tag: SettingsTag.Updates, label: t("sections.updates"), icon: Download },
        { tag: SettingsTag.System, label: t("sections.system"), icon: Activity },
        { tag: EDIT_CONFIG, label: t("nav.openConfig"), icon: FileText },
      ],
    },
  ];
}
