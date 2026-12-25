import type { JSX } from "react";

import { IconAction as BaseIconAction, type IconActionProps } from "../ui/IconAction";
import { useDirector } from "./DirectorScope";
import { dotInkStyle } from "./director-state";

/** The app's icon action, with Director's colour as its accent. */
export function IconAction(props: IconActionProps): JSX.Element {
  const director = useDirector();
  return <BaseIconAction style={props.tone === "accent" ? dotInkStyle(director?.accent) : undefined} {...props} />;
}
