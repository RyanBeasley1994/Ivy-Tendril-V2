import { supportApi } from "../../api/support";
import React from "react";
import { ChartBar, FolderKanban, LifeBuoy, MessageCircle, PanelLeftClose, PanelLeftOpen, ShieldAlert } from "lucide-react";
import { cn } from "@ivy-interactive/components/ui";
import { useShell } from "@ivy-interactive/components/tendril";

/**
 * The slim icon column left of the project list: the app's places (projects, global chat, insights,
 * security, support), the fold button at the top and a slot at the bottom for settings. It is always
 * there; folding hides the list beside it, not this.
 */
export const ShellRail: React.FC<{
  activeNav: string;
  supportUnread: number;
  supportLabel: string;
  insightsLabel: string;
  onSelectNav: (navId: string) => void;
  /** Settings, usually: a node that renders its own trigger. */
  footer?: React.ReactNode;
}> = ({ activeNav, supportUnread, supportLabel, insightsLabel, onSelectNav, footer }) => {
  const { collapsed, toggle } = useShell();
  // Dashboard and Insights are one page, under either address. Projects stays lit inside a project.
  const isActive = (id: string) =>
    activeNav === id ||
    (id === "insights" && activeNav === "dashboard") ||
    (id === "projects" && (activeNav === "projects" || activeNav.startsWith("project-")));

  const item = (id: string, label: string, icon: React.ReactNode, badge?: number) => (
    <button
      key={id}
      type="button"
      data-drawer-close
      onPointerEnter={id === "support" ? supportApi.warmInbox : undefined}
      onFocus={id === "support" ? supportApi.warmInbox : undefined}
      onClick={() => onSelectNav(id)}
      aria-current={isActive(id) ? "page" : undefined}
      aria-label={label}
      title={label}
      data-testid={`rail-${id}`}
      className={cn(
        "relative grid size-10 shrink-0 place-items-center rounded-xl transition-colors",
        isActive(id) ? "bg-foreground/10 text-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground",
      )}
    >
      {icon}
      {badge ? (
        <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-primary px-1 text-center font-mono text-[9.5px] font-semibold leading-4 text-primary-foreground">
          {badge}
        </span>
      ) : null}
    </button>
  );

  return (
    <>
      <button
        type="button"
        onClick={toggle}
        aria-label={collapsed ? "Open the list" : "Close the list"}
        title={collapsed ? "Open the list (⌘B)" : "Close the list (⌘B)"}
        data-testid="rail-fold"
        className="mb-2 grid size-10 shrink-0 place-items-center rounded-xl text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
      >
        {collapsed ? <PanelLeftOpen className="size-[18px]" aria-hidden="true" /> : <PanelLeftClose className="size-[18px]" aria-hidden="true" />}
      </button>
      {item("projects", "Projects", <FolderKanban className="size-[18px]" aria-hidden="true" />)}
      {item("global-chat", "Global chat", <MessageCircle className="size-[18px]" aria-hidden="true" />)}
      {item("insights", insightsLabel, <ChartBar className="size-[18px]" aria-hidden="true" />)}
      {item("security", "Security", <ShieldAlert className="size-[18px]" aria-hidden="true" />)}
      {item("support", supportLabel, <LifeBuoy className="size-[18px]" aria-hidden="true" />, supportUnread)}
      <div className="min-h-4 flex-1" />
      {footer}
    </>
  );
};
