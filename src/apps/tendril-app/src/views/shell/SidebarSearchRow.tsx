import React from "react";
import { Plus, Search } from "lucide-react";

/** The list pane's top: a search pill (opens the ⌘K palette) and a button for a new project. */
export const SidebarSearchRow: React.FC<{ onSearch?: () => void; onAddProject?: () => void }> = ({ onSearch, onAddProject }) => (
  <div className="flex shrink-0 items-center gap-2 px-1" data-testid="sidebar-search-row">
    <button
      type="button"
      onClick={onSearch}
      className="flex h-10 min-w-0 flex-1 items-center gap-2.5 rounded-full bg-secondary/70 px-3.5 text-left text-[13.5px] text-muted-foreground transition-colors hover:bg-secondary"
      aria-label="Search"
      data-testid="sidebar-search"
    >
      <Search className="size-4 shrink-0" aria-hidden="true" />
      <span className="flex-1 truncate">Search</span>
      <span className="font-mono text-[11px] opacity-70">⌘K</span>
    </button>
    {onAddProject && (
      <button
        type="button"
        onClick={onAddProject}
        aria-label="New project"
        title="New project"
        data-testid="sidebar-add-project"
        className="grid size-10 shrink-0 place-items-center rounded-full bg-secondary/70 text-foreground transition-colors hover:bg-secondary"
      >
        <Plus className="size-[18px]" aria-hidden="true" />
      </button>
    )}
  </div>
);
