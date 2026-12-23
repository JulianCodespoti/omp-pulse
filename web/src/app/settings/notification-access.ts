import {
  hasNativeNotificationControls,
  readNativeNotificationPrefs,
  readNativeNotificationStatus,
  requestNativeNotificationPermission,
  writeNativeNotificationPrefs,
} from "../../platform/native-notifications";
import { isPushSupported, pushStatus, pushSubscriptionStatus } from "../../platform/push";
import { turnOnPush } from "./use-push-notifications";

export type NotificationAccess = { available: boolean; on: boolean; blocked: boolean };

export const UNAVAILABLE: NotificationAccess = { available: false, on: false, blocked: false };

/**
 * Where notifications stand on this device. Native shell: the permission is
 * askable, or granted with the switch off. Browser: push is supported and the
 * permission is still undecided, or granted while this pairing has no
 * subscription. Unpairing ends the subscription and leaves the permission, so
 * a browser that paired again got no alerts and was never asked. A read that
 * fails counts as unavailable, so the ask never shows on a guess.
 */
export async function readNotificationAccess(): Promise<NotificationAccess> {
  try {
    if (hasNativeNotificationControls()) {
      const [prefs, status] = await Promise.all([readNativeNotificationPrefs(), readNativeNotificationStatus()]);
      if (!status.paired) return UNAVAILABLE;
      if (status.permission === "blocked") return { available: false, on: false, blocked: true };
      const on = status.permission === "granted" && prefs.enabled;
      return { available: !on, on, blocked: false };
    }
    if (!isPushSupported()) return UNAVAILABLE;
    const permission = pushStatus();
    if (permission === "denied") return { available: false, on: false, blocked: true };
    if (permission === "granted") {
      const subscribed = await pushSubscriptionStatus();
      return subscribed === null ? UNAVAILABLE : { available: !subscribed, on: subscribed, blocked: false };
    }
    return { available: true, on: false, blocked: false };
  } catch {
    return UNAVAILABLE;
  }
}

/**
 * The same enabling Settings › Notifications performs: the system prompt when
 * Android still asks, then the master switch; in a browser, the push subscribe.
 * False means the user or the system refused.
 */
export async function turnOnNotifications(): Promise<boolean> {
  if (!hasNativeNotificationControls()) return turnOnPush();
  const [prefs, status] = await Promise.all([readNativeNotificationPrefs(), readNativeNotificationStatus()]);
  if (status.permission !== "granted" && !(await requestNativeNotificationPermission())) return false;
  if (!prefs.enabled) await writeNativeNotificationPrefs({ enabled: true });
  return true;
}
