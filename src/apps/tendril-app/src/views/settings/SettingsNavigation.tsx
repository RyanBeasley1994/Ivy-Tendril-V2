import React, { useState } from "react";
import { FileText, Folder, Plus, Search } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ivy-interactive/components/ui";
import { useTranslation } from "../../i18n";
import { SidebarExpandableRow, SidebarRow, SidebarSubItem } from "./SidebarListRow";
import { projectTag, type SettingsSection } from "./sections";
import type { ProjectEntry } from "./projectConfig";

export const ADD_PROJECT = "add-project";
export const EDIT_CONFIG = "config.yaml";

interface Props {
  sections: SettingsSection[];
  projects: Pick<ProjectEntry, "name" | "color">[];
  active: string;
  expanded: boolean;
  onExpand: (expanded: boolean) => void;
  onSelect: (tag: string) => void;
}

export function SettingsNavigation({
  sections,
  projects,
  active,
  expanded,
  onExpand,
  onSelect,
}: Props) {
  const { t } = useTranslation("settings");
  const [search, setSearch] = useState("");
  const query = search.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(query);
  const projectItems = [
    ...projects.map(({ name, color }, index) => ({
      tag: projectTag(index),
      label: name,
      color: color.trim() || "Slate",
      icon: Folder,
      testId: `settings-row-project-${index}`,
    })),
    {
      tag: ADD_PROJECT,
      label: t("nav.addProject"),
      icon: Plus,
      color: undefined,
      testId: "settings-row-add-project",
    },
  ];
  const config = { tag: EDIT_CONFIG, label: t("nav.openConfig"), icon: FileText };
  const sectionMatches = (section: SettingsSection) =>
    matches(section.label) || matches(section.group);
  const visible = sections.filter(
    (section) =>
      sectionMatches(section) ||
      (section.expandable && projectItems.some((item) => matches(item.label))),
  );
  const showConfig = matches(config.label);
  const select = (tag: string) => {
    if (projectItems.some((item) => item.tag === tag)) onExpand(true);
    setSearch("");
    onSelect(tag);
  };
  const mobileItems = [
    ...sections.flatMap<{ tag: string; label: string; icon: SettingsSection["icon"] }>((section) =>
      section.expandable ? projectItems : [section],
    ),
    config,
  ];

  return (
    <>
      <aside className="hidden w-56 shrink-0 flex-col border-r border-border bg-muted/30 @3xl:flex">
        <div className="px-3 pt-4 pb-2">
          <label className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring">
            <Search className="size-4 shrink-0" aria-hidden />
            <input
              type="search"
              aria-label={t("nav.search")}
              placeholder={t("nav.search")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && search) {
                  event.stopPropagation();
                  setSearch("");
                }
              }}
              className="h-9 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>
        </div>
        <nav
          aria-label={t("nav.ariaLabel")}
          role="tablist"
          aria-orientation="vertical"
          data-testid="settings-sidebar"
          className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 [&_[aria-selected=true]]:bg-primary/10 [&_[aria-selected=true]]:font-semibold [&_[aria-selected=true]>svg]:text-primary"
        >
          {!visible.length && !showConfig && (
            <p role="status" className="p-3 text-sm text-muted-foreground">
              {t("nav.noResults")}
            </p>
          )}
          {visible.map((section, index) => {
            const children = sectionMatches(section)
              ? projectItems
              : projectItems.filter((item) => matches(item.label));
            const open = expanded || !!query;
            return (
              <React.Fragment key={section.tag}>
                {section.group !== visible[index - 1]?.group && (
                  <div
                    className="px-2.5 pb-1 pt-4 text-xs font-semibold text-muted-foreground first:pt-2"
                    data-testid="settings-group"
                  >
                    {section.group}
                  </div>
                )}
                {section.expandable ? (
                  <>
                    <SidebarExpandableRow
                      icon={section.icon}
                      label={section.label}
                      expanded={open}
                      selected={!open && projectItems.some((item) => item.tag === active)}
                      onClick={() => {
                        if (query || (!open && !projectItems.some((item) => item.tag === active)))
                          select(children[0].tag);
                        else onExpand(!open);
                      }}
                      testId="settings-row-projects"
                    />
                    {open &&
                      children.map((item) => (
                        <SidebarSubItem
                          key={item.tag}
                          label={item.label}
                          color={item.color}
                          icon={item.color ? undefined : Plus}
                          selected={active === item.tag}
                          onClick={() => select(item.tag)}
                          testId={item.testId}
                        />
                      ))}
                  </>
                ) : (
                  <SidebarRow
                    icon={section.icon}
                    label={section.label}
                    selected={active === section.tag}
                    onClick={() => select(section.tag)}
                    testId={`settings-row-${section.tag}`}
                  />
                )}
              </React.Fragment>
            );
          })}
          {showConfig && (
            <div className="mt-3 border-t border-border pt-2">
              <SidebarRow
                icon={config.icon}
                label={config.label}
                selected={active === config.tag}
                onClick={() => select(config.tag)}
                testId="settings-row-open-config"
              />
            </div>
          )}
        </nav>
      </aside>
      <div className="shrink-0 border-b border-border bg-muted/30 p-3 @3xl:hidden">
        <Select value={active} onValueChange={select}>
          <SelectTrigger
            aria-label={t("nav.mobilePickerLabel")}
            data-testid="settings-mobile-picker"
            className="w-full min-w-0"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {mobileItems.map((item) => (
              <SelectItem key={item.tag} value={item.tag}>
                <span className="flex min-w-0 items-center gap-2">
                  <item.icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="max-w-[65vw] truncate">{item.label}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </>
  );
}
