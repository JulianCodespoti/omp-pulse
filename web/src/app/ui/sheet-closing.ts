import { createContext } from "react";

// A sheet can keep its last paint through the exit animation. Work started by
// its controls still belongs to the open visit, not to the animation.
export const SheetClosingContext = createContext(false);
