import { useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  SidebarListRowExpandable,
  SidebarListRow,
  SidebarListRowSubItem,
} from "@ivy-interactive/components/ui";
import { useTranslation } from "../../i18n";
import { EDIT_CONFIG, type Destination, type SettingsGroup } from "./sections";

interface Props {
  groups: SettingsGroup[];
  active: string;
  onSelect: (tag: string) => void;
}

export function SettingsNavigation({ groups, active, onSelect }: Props) {
  const { t } = useTranslation("settings");
  const [mobileOpen, setMobileOpen] = useState(false);
  const [search, setSearch] = useState("");
  const current =
    groups.find((group) => group.items.some((item) => item.tag === active)) ?? groups[0];
  const page = current.items.find((item) => item.tag === active) ?? current;
  const [expanded, setExpanded] = useState<string | null>(current.tag);
  const query = search.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(query);
  const results = query
    ? groups.flatMap((group) =>
        matches(group.label) ? group.items : group.items.filter((item) => matches(item.label)),
      )
    : [];

  function destination(item: Destination, nested: boolean) {
    const Row = nested || item.color ? SidebarListRowSubItem : SidebarListRow;
    return (
      <Row
        key={item.tag}
        label={item.label}
        icon={item.color ? undefined : item.icon}
        color={item.color}
        selected={active === item.tag}
        className="min-h-9"
        onClick={() => {
          setExpanded(groups.find((group) => group.items.includes(item))?.tag ?? null);
          setSearch("");
          setMobileOpen(false);
          onSelect(item.tag);
        }}
        testId={`settings-row-${item.tag === EDIT_CONFIG ? "open-config" : item.tag.replace(":", "-")}`}
      />
    );
  }

  const menu = (
    <nav
      aria-label={t("nav.ariaLabel")}
      data-testid="settings-sidebar"
      className="flex min-h-0 flex-1 flex-col gap-3 p-3 [&_[data-selected=true]]:bg-primary/10 [&_[data-selected=true]]:font-semibold [&_[data-selected=true]>svg]:text-primary"
    >
      <label className="flex shrink-0 items-center gap-2 rounded-lg border border-border bg-background px-2.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring">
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
      <div className="min-h-0 space-y-1 overflow-y-auto p-0.5">
        {query ? (
          results.length ? (
            results.map((item) => destination(item, false))
          ) : (
            <p role="status" className="px-2 py-3 text-sm text-muted-foreground">
              {t("nav.noResults")}
            </p>
          )
        ) : (
          groups.map((group) => {
            if (group.items.length === 1 && group.tag === group.items[0].tag)
              return destination(group.items[0], false);
            const open = expanded === group.tag;
            return (
              <div key={group.tag}>
                <SidebarListRowExpandable
                  label={group.label}
                  icon={group.icon}
                  selected={!open && current.tag === group.tag}
                  expanded={open}
                  testId={`settings-row-${group.tag}`}
                  className="min-h-9"
                  onClick={() => setExpanded(open ? null : group.tag)}
                />
                {open && (
                  <div className="ml-4 border-l border-border">
                    {group.items.map((item) => destination(item, true))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </nav>
  );

  return (
    <>
      <aside className="hidden w-56 shrink-0 flex-col border-r border-border bg-muted/30 @3xl:flex">
        {menu}
      </aside>
      <div className="shrink-0 border-b border-border p-3 @3xl:hidden">
        <Popover
          open={mobileOpen}
          onOpenChange={(open) => {
            setMobileOpen(open);
            setSearch("");
            setExpanded(current.tag);
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="settings-mobile-picker"
              aria-label={`${t("nav.mobilePickerLabel")}: ${page.label}`}
              className="flex w-full items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm font-medium"
            >
              <page.icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">{page.label}</span>
              <ChevronDown className="ml-auto size-4 shrink-0" aria-hidden />
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            onOpenAutoFocus={(event) => event.preventDefault()}
            className="flex max-h-[min(75dvh,var(--radix-popover-content-available-height))] w-[var(--radix-popover-trigger-width)] flex-col p-0"
          >
            {menu}
          </PopoverContent>
        </Popover>
      </div>
    </>
  );
}
