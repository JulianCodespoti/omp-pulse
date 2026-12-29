// "Another extension" for e2e/omp/verify-private-surfaces.py: it only uses its
// own ctx, so what it shows must reach Pulse the way any extension's output
// does. omp 19.3.0 gave each extension its own UI facade, and widgets set
// through one stopped reaching the phone while Pulse's own still did.
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";

const OUT = process.env.PULSE_PROBE_OUT ?? "";
const GO = process.env.PULSE_PROBE_GO ?? "";

const FORM = `<form><fieldset><legend>Share the build log?</legend>
  <label><input type="radio" name="share" value="yes" checked> Yes</label>
  <label><input type="radio" name="share" value="no"> No</label></fieldset></form>`;

/** Hold a command open until the suite has seen what it showed. */
async function released(step: string): Promise<void> {
  for (let waited = 0; waited < 60_000 && !existsSync(`${GO}.${step}`); waited += 50) await sleep(50);
}

export default function privateSurfacesProbe(pi: ExtensionAPI): void {
  const command = (name: string, run: (ctx: ExtensionCommandContext, args: string) => Promise<unknown>): void => {
    pi.registerCommand(name, {
      description: "omp-pulse compatibility probe",
      handler: async (args, ctx) => {
        let entry: Record<string, unknown>;
        try {
          entry = { name, value: (await run(ctx, args)) ?? null };
        } catch (error) {
          entry = { name, error: String(error) };
        }
        appendFileSync(OUT, `${JSON.stringify(entry)}\n`);
      },
    });
  };

  command("probe-output", async (ctx, args) => {
    const tag = args.trim();
    ctx.ui.setWidget("probe-widget", [`Build ${tag}: 3 of 5`]);
    ctx.ui.setStatus("probe-status", `Deploying ${tag}`);
    ctx.ui.notify(`Tests passed ${tag}`, "info");
    ctx.ui.setEditorText(`Draft ${tag}`);
    await released(`${tag}-shown`);
    ctx.ui.setWidget("probe-widget", undefined);
    ctx.ui.setStatus("probe-status", undefined);
    ctx.ui.setEditorText("");
    ctx.ui.pasteToEditor(`Pasted ${tag}`);
    await released(`${tag}-cleared`);
    ctx.ui.setEditorText("");
    return tag;
  });

  command("probe-select", (ctx) => ctx.ui.select("Probe pick", ["Alpha", "Beta"]));
  command("probe-confirm", (ctx) => ctx.ui.confirm("Probe confirm", "Proceed with the probe?"));
  command("probe-input", (ctx) => ctx.ui.input("Probe name", "e.g. main"));
  command("probe-editor", (ctx) => ctx.ui.editor("Probe notes", "first line"));
  // What omp raises for an MCP server's question.
  command("probe-elicit", async (ctx) => {
    const ui = ctx.ui as { declinableFormDialog?: (html: string) => Promise<unknown> };
    return ui.declinableFormDialog ? ui.declinableFormDialog(FORM) : "unsupported";
  });

  // The host UI methods omp has now. One the suite does not know is how a break
  // starts: `setOwnedWidget` and `declinableFormDialog` both appeared this way.
  command("probe-ui-methods", async () => {
    const host = pi as unknown as {
      pi?: { AgentRegistry?: { global(): { get(id: string): { session?: {
        extensionRunner?: { getUIContext?(): Record<string, unknown> };
      } } | undefined } } };
    };
    const ui = host.pi?.AgentRegistry?.global().get("Main")?.session?.extensionRunner?.getUIContext?.() ?? {};
    return Object.keys(ui).filter((key) => typeof ui[key] === "function").sort();
  });

  // Which of these the running session lacks. A missing one reads as "not
  // waiting", so nothing would fail where it is used.
  command("probe-run-state", async (_ctx, args) => {
    const host = pi as unknown as { pi?: { AgentRegistry?: { global(): { get(id: string): { session?: object } | undefined } } } };
    const session = host.pi?.AgentRegistry?.global().get("Main")?.session ?? {};
    const missing = ["isStreaming", "isCompacting", "isRetrying"].filter((key) => !(key in session));
    if (args.trim() === "legacy") {
      if (!("hasPendingAsyncWork" in session) || typeof session.hasPendingAsyncWork !== "function" ||
        typeof session.hasPendingAsyncWork() !== "boolean") missing.push("hasPendingAsyncWork()");
    } else {
      missing.push(...["isRunActive", "wakeSources"].filter((key) => !(key in session)));
    }
    return missing;
  });

  // omp's own writer, called directly: its indexer otherwise runs in a shared
  // background process, on its own schedule. Imported late because omp before
  // 19.1 has no such module, and a static import would stop this file loading.
  command("probe-index", async () => {
    const index = await import("@oh-my-pi/pi-coding-agent/session/transcript-index").catch(() => undefined);
    if (!index) return "unsupported";
    const result = await index.syncTranscriptIndex({ sessionsRoot: process.env.PULSE_PROBE_SESSIONS });
    index.closeTranscriptIndex();
    return result;
  });
}
