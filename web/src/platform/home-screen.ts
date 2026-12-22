import { devicePlatform } from "./device-context";

/**
 * This page is a browser tab on an iPhone or iPad, where notifications exist
 * only for an app opened from the Home Screen. That app also keeps its own
 * storage: a phone paired in the tab is still unpaired there, and the code it
 * used is spent.
 */
export function needsHomeScreen(): boolean {
  if (typeof navigator === "undefined" || devicePlatform() !== "iOS/iPadOS") return false;
  return (navigator as Navigator & { standalone?: boolean }).standalone !== true;
}
