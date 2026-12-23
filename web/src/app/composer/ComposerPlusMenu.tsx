import { BookOpenIcon, CameraIcon, FileTextIcon, HistoryIcon, ImageIcon, PlusIcon, SmartphoneIcon, SquareSlashIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useBackLayer } from "../back-layer";
import { PluginMenuItems } from "../plugins/PluginMenuItems";
import { usePluginSlot } from "../plugins/use-plugin-host";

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
        <DropdownMenuGroup>
          <DropdownMenuItem data-testid="composer-add-image" disabled={images.disabled} onClick={images.onAdd}>
            <ImageIcon aria-hidden />Add image
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="composer-take-photo" disabled={images.disabled} onClick={images.onTake}>
            <CameraIcon aria-hidden />Take photo
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="composer-add-file" disabled={images.disabled} onClick={images.onAddFile}>
            <FileTextIcon aria-hidden />Add file
          </DropdownMenuItem>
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
