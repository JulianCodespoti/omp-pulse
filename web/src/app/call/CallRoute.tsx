import { BluetoothIcon, HeadphonesIcon, SmartphoneIcon, Volume2Icon } from "lucide-react";
import type { JSX } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuChoice, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { AudioRouteKind, AudioRoutes } from "../../platform/native-call";
import { voiceCall } from "../../runtime/voice-call";

const ICONS: Record<AudioRouteKind, typeof Volume2Icon> = {
  bluetooth: BluetoothIcon, headset: HeadphonesIcon, phone: SmartphoneIcon, speaker: Volume2Icon,
};

/** Where the call is heard: the car or headset, the speaker, or the phone held to the ear. */
export function CallRoute({ routes }: { routes: AudioRoutes }): JSX.Element {
  const current = routes.options.find((option) => option.id === routes.current);
  const Icon = ICONS[current?.kind ?? "speaker"];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={
        <Button type="button" variant="secondary" size="icon" className="size-11 rounded-full" data-testid="call-route"
          aria-label={`Audio: ${current?.name ?? "choose"}`}><Icon aria-hidden /></Button>
      } />
      <DropdownMenuContent side="top" align="end" sideOffset={10}>
        {routes.options.map((option) => {
          const OptionIcon = ICONS[option.kind];
          return (
            <DropdownMenuChoice
              key={option.id}
              icon={<OptionIcon className="size-4" />}
              title={option.name}
              selected={option.id === routes.current}
              onClick={() => voiceCall.setRoute(option.id)}
            />
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
