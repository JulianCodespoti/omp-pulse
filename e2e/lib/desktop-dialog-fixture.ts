// Loaded only by the isolated desktop TUI compatibility suite. The result is
// written by the real dialog callbacks, not by the phone or its daemon.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

export default function desktopDialogFixture(pi: ExtensionAPI) {
  const tmp = process.env.OMP_PULSE_TEST_TMP;
  if (!tmp || process.env.PI_CODING_AGENT_DIR !== join(tmp, 'agent')) throw new Error('Isolated desktop TUI required');
  pi.registerCommand('pulse-dialog-check', {
    description: 'Verify delivery of two desktop questions',
    handler: async (_args, ctx) => {
      // These are the two question kinds the native host sends to guests.
      // Hook input (which can collect secrets) is a local TUI dialog, not one.
      const first = await ctx.ui.editor('Name the desktop build');
      const second = await ctx.ui.select('Name the desktop release', ['Birch', 'Juniper']);
      await writeFile(join(tmp, 'desktop-dialog-answers.json'), JSON.stringify([first, second]));
    },
  });
}
