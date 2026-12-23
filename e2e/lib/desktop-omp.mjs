// A real omp in a terminal of its own, standing in for the one on the user's
// computer: it loads the repo's extension, so the test daemon sees a linked
// desktop, and it is prompted by typing.

import { spawn } from "child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * `tmp` and `sessionDir` must lie in the harness scratch directory. `model` is
 * a `testModel()` answer. Resolves once the editor takes keys; throws when omp
 * does not start, or starts with another model.
 */
export async function startDesktopOmp({ tmp, stateDir, sessionDir, model }) {
  const cwd = `${tmp}/bridge-desktop`;
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const extensions = new URL("../../extensions/", import.meta.url);
  const extension = `${tmp}/omp-pulse-control.ts`;
  writeFileSync(
    extension,
    readFileSync(new URL("omp-pulse-control.ts", extensions), "utf8").replace("__OMP_PULSE_STATE_DIR_JSON__", JSON.stringify(stateDir)),
  );
  // Every module the extension imports: a list here missed the third one, and the
  // extension then failed to load without a word.
  for (const helper of readdirSync(extensions).filter((name) => /^pulse-.*\.ts$/.test(name))) {
    writeFileSync(`${tmp}/${helper}`, readFileSync(new URL(helper, extensions), "utf8"));
  }
  // What happened inside this omp, as its own extension API reports it.
  const observed = `${tmp}/desktop-events.jsonl`;
  const observer = `${tmp}/observer.ts`;
  writeFileSync(observer, `import { appendFileSync } from "node:fs";
export default function (pi) {
  const note = (row) => appendFileSync(${JSON.stringify(observed)}, JSON.stringify(row) + "\\n");
  pi.on("session_start", (_event, ctx) => note({ type: "session_start", pid: process.pid,
    sessionFile: ctx.sessionManager.getSessionFile(), model: { provider: ctx.model?.provider, id: ctx.model?.id } }));
  pi.on("message_start", (event) => note({ type: "message_start", message: event.message }));
  pi.on("agent_end", () => note({ type: "agent_end" }));
}
`);
  const events = () =>
    existsSync(observed) ? readFileSync(observed, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const env = { ...process.env, OMP_PULSE_STATE_DIR: stateDir, TERM: "xterm-256color" };
  delete env.OMP_PULSE_CHILD;
  const quote = (word) => `'${word.replaceAll("'", `'\\''`)}'`;
  const omp = ["omp", "--model", `${model.provider}/${model.id}`, "--no-lsp", "--no-skills", "--no-rules", "--no-extensions",
    "-e", extension, "-e", observer, "--cwd", cwd, "--session-dir", sessionDir, "--no-title"].map(quote).join(" ");
  // `script` is the terminal; without a size omp has no room to draw its editor.
  const terminal = spawn("script", ["-qefc", `stty rows 40 cols 120; exec ${omp}`, "/dev/null"], { env, stdio: ["pipe", "pipe", "inherit"] });
  let screen = "", pid = 0;
  terminal.stdout.on("data", (chunk) => { screen = (screen + chunk).slice(-4000); });
  // `script` gives omp a session of its own, so killing the terminal is not enough.
  const stop = () => {
    try { if (pid) process.kill(pid, "SIGKILL"); } catch { }
    if (terminal.exitCode === null) terminal.kill("SIGKILL");
  };
  try {
    let started;
    for (let i = 0; i < 150 && !started; i++) {
      await sleep(200);
      started = events().find((e) => e.type === "session_start");
    }
    if (!started) throw new Error(`the desktop's omp did not start: ${screen}`);
    pid = started.pid;
    if (started.model.provider !== model.provider || started.model.id !== model.id) throw new Error(`Refusing model-backed test without ${model.provider}/${model.id}`);
    if (typeof started.sessionFile !== "string" || !started.sessionFile) throw new Error("the desktop reports no session file");
    await sleep(1500); // the editor takes keys once the first screen is drawn
    return {
      cwd, pid, sessionPath: started.sessionFile, events, stop, screen: () => screen,
      /** Turns this omp has finished. */
      ends: () => events().filter((e) => e.type === "agent_end").length,
      async type(message) {
        terminal.stdin.write(message);
        // Return in the same burst is part of a paste, not the end of a line.
        await sleep(300);
        terminal.stdin.write("\r");
      },
    };
  } catch (error) {
    stop();
    throw error;
  }
}
