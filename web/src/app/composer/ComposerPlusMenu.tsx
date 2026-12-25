import { BookOpenIcon, CameraIcon, FileTextIcon, HistoryIcon, ImageIcon, PlusIcon, SmartphoneIcon, SquareSlashIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useBackLayer } from "../back-layer";
import { PluginMenuItems } from "../plugins/PluginMenuItems";
import { usePluginSlot } from "../plugins/use-plugin-host";

// What people attach most is three tiles across the top, as in ChatGPT; the rest are rows.
const tile = "min-h-20 flex-col justify-center gap-2 rounded-lg bg-surface-2 px-2 text-ui focus:bg-surface-3";

/** Live and draft editors share these actions; extra rows must come from real session capabilities. */
export function ComposerPlusMenu({ images, onHistory, onDeviceContext, onInsertSkill, onCommands, disabled, children }: {
  images: { disabled: boolean; onAdd: () => void; onTake: () => void; onAddFile: () => void };
  onHistory: () => void;
  onDeviceContext?: () => void;
  onInsertSkill?: () => void;
  onCommands?: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pluginActions = usePluginSlot("composer.actions", open);
  useBackLayer(open, { onBack: () => setOpen(false) });

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="More actions"
            data-testid="composer-plus-btn"
            className="size-[40px] shrink-0 rounded-full text-foreground after:-inset-[2px]"
          />
        }
      >
        <PlusIcon aria-hidden className={`size-[24px] transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-45" : ""}`} strokeWidth={1.75} />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={10} className="w-72" data-testid="composer-plus-sheet">
        <DropdownMenuGroup className="grid grid-cols-3 gap-2 px-1.5 pt-1.5">
          <DropdownMenuItem className={tile} data-testid="composer-take-photo" disabled={images.disabled} onClick={images.onTake}>
            <CameraIcon aria-hidden />Camera
          </DropdownMenuItem>
          <DropdownMenuItem className={tile} data-testid="composer-add-image" disabled={images.disabled} onClick={images.onAdd}>
            <ImageIcon aria-hidden />Photos
          </DropdownMenuItem>
          <DropdownMenuItem className={tile} data-testid="composer-add-file" disabled={images.disabled} onClick={images.onAddFile}>
            <FileTextIcon aria-hidden />Files
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="mx-3" />
        <DropdownMenuGroup>
          {onDeviceContext ? (
            <DropdownMenuItem data-testid="composer-device-context" onClick={onDeviceContext}>
              <SmartphoneIcon aria-hidden />Device context
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem data-testid="composer-history" onClick={onHistory}>
            <HistoryIcon aria-hidden />History
          </DropdownMenuItem>
          {onInsertSkill ? (
            <DropdownMenuItem data-testid="composer-insert-skill" onClick={onInsertSkill}>
              <BookOpenIcon aria-hidden />Insert skill
            </DropdownMenuItem>
          ) : null}
          {onCommands ? (
            <DropdownMenuItem data-testid="composer-commands" onClick={onCommands}>
              <SquareSlashIcon aria-hidden />Commands
            </DropdownMenuItem>
          ) : null}
          {children}
        </DropdownMenuGroup>
        <PluginMenuItems variant="dropdown" views={pluginActions.views} onAction={pluginActions.onAction} onClose={() => setOpen(false)} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
