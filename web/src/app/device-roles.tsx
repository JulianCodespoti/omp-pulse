import type { JSX } from "react";

export type DeviceRole = "admin" | "control" | "read";

// One role vocabulary for every screen that names a role: the device rows, the
// Access choice when pairing another device, and the screens an admin-only
// action hides behind. `omp-pulse pair` and `setup` print the same meanings
// (src/server/device_auth.rs).
export const ROLE_LABEL: Record<DeviceRole, string> = {
  admin: "Admin",
  control: "Control",
  read: "Read only",
};
// Model providers are named because they are what people miss: a phone with
// control could not add one, and nothing said so.
export const ROLE_DETAIL: Record<DeviceRole, string> = {
  admin: "Can do everything",
  control: "Can\u2019t add model providers or devices",
  read: "Can only read chats",
};

/**
 * How a phone that is not an admin becomes one. A role cannot be changed, so
 * it pairs again; `omp-pulse pair` issues admin codes by default. Shown
 * wherever an admin-only action is out of reach: phones paired under the old
 * control default found Model providers read-only with no hint why or what to do.
 */
export function BecomeAdmin(): JSX.Element {
  return (
    <>
      Run <code className="font-mono text-code text-foreground">omp-pulse pair</code> on the computer, then pair this phone again.
    </>
  );
}
