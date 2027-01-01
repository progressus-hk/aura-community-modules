/**
 * Aura-native AccountMenu replacement for Crystal Design.
 *
 * Replaces Crystal's `OfflineAccountMenu` via Vite alias in `vite.full.config.ts`
 * so the sidebar footer exposes only Settings (no cloud authentication actions).
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { Settings2, User } from "@repo/ui-kit/icons";
import { ContextMenu } from "@repo/ui-kit/overlays";
import { cn } from "@repo/ui-kit/utils/cn";
import { useOpenSettings } from "@/features/settings/useOpenSettings";
import { SETTINGS_SHORTCUT } from "@/features/settings/useSettingsShortcut";
import { MenuShortcutBadge } from "@/shared/app-shell/menu/ShortcutBadge";
import { SIDEBAR_ROW_CLASS_NAME } from "@/shared/app-shell/sidebar/rowStyles";

export type AccountMenuAppearance = "menu" | "sidebar";

const SIDEBAR_TRIGGER_CLASS = cn(
  SIDEBAR_ROW_CLASS_NAME,
  "overflow-hidden aria-expanded:bg-[var(--editor-list-hover)]",
);

const MENU_TRIGGER_CLASS =
  "flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-app-control aria-expanded:bg-app-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/30";

export function AccountMenu({
  appearance = "menu",
}: {
  compact?: boolean;
  appearance?: AccountMenuAppearance;
}) {
  const openSettings = useOpenSettings();

  return (
    <ContextMenu>
      <ContextMenu.ButtonTrigger
        label="Workspace menu"
        className={
          appearance === "sidebar"
            ? cn(SIDEBAR_TRIGGER_CLASS, "whitespace-nowrap")
            : MENU_TRIGGER_CLASS
        }
      >
        {appearance === "sidebar" ? (
          <User
            aria-hidden="true"
            size={16}
            strokeWidth={1.5}
            className="shrink-0"
          />
        ) : null}
        Local files
      </ContextMenu.ButtonTrigger>
      <ContextMenu.Content>
        <ContextMenu.Item
          onSelect={openSettings}
          icon={<Settings2 strokeWidth={1.5} />}
          shortcut={<MenuShortcutBadge keys={["ctrl", SETTINGS_SHORTCUT.key]} />}
        >
          Settings
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu>
  );
}
