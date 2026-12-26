import { applyClientUpdate } from "../platform/service-worker";
import type { OmpSessionController } from "../runtime/omp-session-controller";
import { voiceCall } from "../runtime/voice-call";
import { showBanner, showToast } from "./Notices";
import { openSettingsPage } from "./nav/panels";
import { humanizeDaemonError } from "./ui/OwnedBySession";

export function warnBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = "";
}

type UpdateOptions = { onViewPending?: () => void };
let updating: Promise<void> | null = null;

/**
 * The one "update this app now": Settings › About and the version banner both
 * call it. The banner used to open Settings, where a second Update had to be
 * found and tapped (three steps to take one update).
 *
 * A turn runs in omp on the computer, so reloading cannot interrupt it (the
 * app resyncs on load). Blocking on a live turn left Update unusable through
 * any long run. A call and a send still on the phone do need this page.
 *
 * Resolves after requesting a reload, or after reporting pending work or a
 * failure to the user.
 */
export function updateClientNow(controller: OmpSessionController, options: UpdateOptions = {}): Promise<void> {
  // The banner and Settings can both be on screen during a single check.
  updating ??= update(controller, options).finally(() => { updating = null; });
  return updating;
}

async function update(controller: OmpSessionController, options: UpdateOptions): Promise<void> {
  const blocked = () => {
    if (voiceCall.getSnapshot().status !== "idle") {
      showToast("End the call before updating Pulse.", "warn");
      return true;
    }
    if (!controller.getUpdateSafety().pendingWork) return false;
    showToast("A message hasn't been sent yet. Update once it's delivered.", "error", {
      label: options.onViewPending ? "View pending work" : "Open settings",
      onClick: options.onViewPending ?? (() => openSettingsPage("about")),
    });
    return true;
  };
  if (blocked()) return;
  // Settings changes its button. The banner used to disappear on tap and
  // leave no indication that the page was about to reload.
  const dismiss = options.onViewPending ? undefined : showBanner("Updating Pulse");
  try {
    await controller.prepareForUpdate();
    await applyClientUpdate(controller.getUpdateSafety().serverReleaseId);
    // A download can take seconds. Protect work started in the meantime too.
    await controller.prepareForUpdate();
    if (blocked()) return;
    // The native question stops drawing until answered, even on Android.
    // Leave the draft writer and the guard on ordinary navigation alone.
    window.removeEventListener("beforeunload", warnBeforeUnload);
    window.location.reload();
  } catch (cause) {
    showToast(humanizeDaemonError(cause), "error", {
      label: "Try again",
      onClick: () => { window.dispatchEvent(new Event("app:update-now")); },
    });
  } finally {
    dismiss?.();
  }
}
