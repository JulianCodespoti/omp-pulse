import { useState } from "react";
import { ShapesIcon, WandSparklesIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SearchField } from "../ui/SearchField";
import { Row, RowGroup } from "../ui/Row";
import { setChatIcon, useCheckIns } from "./check-ins";
import { chatIcons, findIcons, type IconName } from "./chat-icons";
import { fingerprint } from "./control-room";

export function ChatIconRow({ path, open }: { path: string; open: () => void }) {
  const { icons } = useCheckIns();
  const choice = icons[fingerprint(window.location.origin, path)];
  const Glyph = choice ? chatIcons[choice.name][0] : ShapesIcon;
  return <Row testId="settings-chat-icon" leading={<Glyph />} title="Chat icon" chevron onClick={open} />;
}

/** Selection is a preference on this device, never a change to the session file. */
export function ChatIconPicker({ path, back }: { path: string; back: () => void }) {
  const { icons, slots } = useCheckIns();
  const [query, setQuery] = useState("");
  const id = fingerprint(window.location.origin, path);
  const current = icons[id];
  const taken = new Set(slots.flatMap(slot => slot && slot !== id && icons[slot] ? [icons[slot].name] : []));
  const matches = findIcons(query);
  function choose(name: IconName | null) {
    setChatIcon(id, name);
    back();
  }
  return (
    <div className="flex flex-col gap-4" data-testid="chat-icon-picker">
      <RowGroup>
        <Row testId="chat-icon-auto" title="Automatic" aria-pressed={!current?.custom} leading={<WandSparklesIcon />} selected={!current?.custom} onClick={() => choose(null)} />
      </RowGroup>
      <SearchField placeholder="Find an icon" value={query} onChange={setQuery} />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(46px,1fr))] justify-items-center gap-y-1" role="group" aria-label="Chat icons">
        {matches.map(name => {
          const [Glyph] = chatIcons[name];
          const used = taken.has(name);
          const label = used ? `${name} (in use)` : name;
          return (
            <Button key={name} type="button" size="icon" variant={current?.name === name ? "primary" : "ghost"}
              aria-pressed={current?.custom === name} aria-label={label} title={label} disabled={used} onClick={() => choose(name)}>
              <Glyph aria-hidden className="size-[21px]" strokeWidth={1.8} />
            </Button>
          );
        })}
      </div>
      {!matches.length && <p role="status" className="text-center text-ui text-muted-foreground">No matching icons</p>}
    </div>
  );
}
