// Run inside the real TUI. The receipt records the callbacks' return values,
// not the daemon's acknowledgement of the browser's answer.
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const FORM = `<form>
  <input type="hidden" name="source" value="desktop-fixture">
  <fieldset><legend>Which desktop channel?</legend>
    <label><input type="radio" name="channel" value="preview" checked> Preview</label>
    <label><input type="radio" name="channel" value="stable"> Stable</label>
  </fieldset>
  <label>Desktop copies <input type="number" name="copies" min="1" max="5" required></label>
</form>`;

export default function desktopDialogFixture(pi: ExtensionAPI) {
  const tmp = process.env.OMP_PULSE_TEST_TMP;
  if (!tmp || process.env.PI_CODING_AGENT_DIR !== join(tmp, "agent")) throw new Error("Isolated desktop TUI required");
  pi.registerCommand("pulse-dialog-check", {
    description: "Verify phone answers reach desktop dialog callbacks",
    handler: async (_args, ctx) => {
      const form = ctx.ui.formDialog?.bind(ctx.ui);
      // The first question proves the command is running. By then this
      // capability marker is complete, including on omp before formDialog.
      await writeFile(join(tmp, "desktop-dialog-form.json"), JSON.stringify(Boolean(form)));
      const build = await ctx.ui.editor("Name the desktop build");
      const release = await ctx.ui.select("Name the desktop release", ["Birch", "Juniper"]);
      const submitted = form ? await form(FORM) : undefined;
      const receipt = join(tmp, "desktop-dialog-answers.json");
      await writeFile(`${receipt}.tmp`, JSON.stringify([build, release, submitted?.data ?? null]));
      await rename(`${receipt}.tmp`, receipt);
    },
  });
}
