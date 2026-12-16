import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { i18n } from "../../i18n";
import { SettingsNavigation } from "./SettingsNavigation";
import { settingsGroups, SettingsTag, projectTag, EDIT_CONFIG } from "./sections";

function setup() {
  const onSelect = vi.fn();
  const groups = settingsGroups(
    false,
    [
      { name: "Atlas", color: "Blue" },
      { name: "River", color: "" },
    ],
    i18n.getFixedT(null, "settings"),
  );
  render(
    <SettingsNavigation groups={groups} active={SettingsTag.Appearance} onSelect={onSelect} />,
  );
  return { menu: within(screen.getByTestId("settings-sidebar")), onSelect };
}

test("shows six destinations and opens one group at a time without navigating", () => {
  const { menu, onSelect } = setup();
  expect(menu.getAllByRole("button")).toHaveLength(6);
  fireEvent.click(menu.getByText("Agents"));
  expect(menu.getByText("Coding agents")).toBeVisible();
  fireEvent.click(menu.getByText("Advanced"));
  expect(menu.queryByText("Coding agents")).toBeNull();
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.click(menu.getByText("Updates"));
  expect(onSelect).toHaveBeenCalledWith(SettingsTag.Updates);
  fireEvent.click(menu.getByText("Open config.yaml"));
  expect(onSelect).toHaveBeenCalledWith(EDIT_CONFIG);
});

test("search finds hidden settings and preserves the original project index", () => {
  const { menu, onSelect } = setup();
  const field = menu.getByRole("searchbox");
  fireEvent.change(field, { target: { value: "vault" } });
  expect(menu.getByRole("status")).toBeVisible();
  fireEvent.change(field, { target: { value: "api" } });
  fireEvent.click(menu.getByText("API keys"));
  expect(onSelect).toHaveBeenLastCalledWith(SettingsTag.ApiKeys);
  fireEvent.change(field, { target: { value: "river" } });
  fireEvent.click(menu.getByText("River"));
  expect(onSelect).toHaveBeenLastCalledWith(projectTag(1));
  expect(field).toHaveValue("");
});
