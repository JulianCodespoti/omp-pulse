import test from "node:test";
import assert from "node:assert/strict";
import { TUI_ONLY_COMMANDS, buildComposerCommands, classifyCommand } from "../src/app/commands/command-registry.ts";
import { compactionChoice, compactionCommand, pluginPromptRefusal, routeComposerText } from "../src/domain/composer-route.ts";
import { rankSlashMatches } from "../src/domain/slash-match.ts";

// The rows omp 18.8.6's RPC catalogue lacks: no RPC-mode handler, TUI only.
const wt = { name: "wt", aliases: ["worktree"], description: "Move this session into a new worktree", source: "builtin" };
const pin = { name: "pin", description: "Pin this session so you can resume it quickly", source: "builtin" };
const model = { name: "model", aliases: ["models"], description: "Choose the model", source: "builtin" };
const catalogue = [wt, pin, model, { name: "compact", source: "builtin" }, { name: "review", source: "skill" }];

test("each TUI-only command has a phone row that runs a phone surface", () => {
  const byName = Object.fromEntries(TUI_ONLY_COMMANDS.map((c) => [c.name, c]));
  assert.equal(byName.tree.picker, "timeline");
  assert.equal(byName.agents.picker, "agents");
  assert.equal(byName.settings.picker, "settings");
  assert.equal(byName.new.picker, "new-session");
  assert.equal(byName.resume.picker, "recent");
  assert.equal(byName.fork.shape, "rpc");
  assert.equal(byName.fork.rpc, "fork");
  for (const c of TUI_ONLY_COMMANDS) assert.equal(c.native, true, c.name);
});

test("/fork copies the whole session while /branch keeps rewinding", () => {
  // omp's /fork (handleForkCommand) forks with no entryId; /branch rewinds.
  const fork = classifyCommand({ name: "fork", source: "builtin" });
  assert.equal(fork.shape, "rpc");
  assert.equal(fork.rpc, "fork");
  const branch = classifyCommand({ name: "branch", aliases: ["rewind"], source: "builtin" });
  assert.equal(branch.shape, "rpc");
  assert.equal(branch.rpc, "branch");
  const row = TUI_ONLY_COMMANDS.find((c) => c.name === "fork");
  assert.doesNotMatch(row.description, /last message/);
});

test("a typed phone-native name ranks first and Enter may take it", () => {
  const withNative = [...catalogue, ...TUI_ONLY_COMMANDS];
  for (const name of ["tree", "new", "resume", "fork", "settings", "agents"]) {
    const ranked = rankSlashMatches(withNative, name);
    assert.equal(ranked.items[0].name, name, name);
    assert.equal(ranked.autoPick, true, name);
  }
});

test("Enter does not take a match that hit only an alias substring or the description", () => {
  // `/tree` reached `/wt` through "worktree"; `/new` through its description.
  const tree = rankSlashMatches(catalogue, "tree");
  assert.equal(tree.items[0].name, "wt");
  assert.equal(tree.autoPick, false);
  const fresh = rankSlashMatches(catalogue, "new");
  assert.equal(fresh.items[0].name, "wt");
  assert.equal(fresh.autoPick, false);
  const resume = rankSlashMatches(catalogue, "resume");
  assert.equal(resume.items[0].name, "pin");
  assert.equal(resume.autoPick, false);
});

test("a name or alias prefix still lets Enter pick", () => {
  assert.deepEqual(rankSlashMatches(catalogue, "mod"), { items: [model], autoPick: true });
  assert.equal(rankSlashMatches(catalogue, "work").autoPick, true);
  assert.equal(rankSlashMatches(catalogue, "work").items[0].name, "wt");
});

test("typed phone-native commands route to the phone, with or without arguments", () => {
  const withNative = [...catalogue, ...TUI_ONLY_COMMANDS];
  assert.deepEqual(routeComposerText("/tree", withNative), { kind: "native", name: "tree" });
  assert.deepEqual(routeComposerText("/resume abc123", withNative), { kind: "native", name: "resume" });
  assert.deepEqual(routeComposerText("/new", withNative), { kind: "native", name: "new" });
  // Advertised builtins and skills keep their routes.
  assert.deepEqual(routeComposerText("/compact", withNative), { kind: "compact-picker" });
  assert.deepEqual(routeComposerText("/review", withNative), { kind: "prompt" });
});

test("bare compact opens the picker; typed focus and styles run without a catalogue", () => {
  assert.deepEqual(routeComposerText("/compact", undefined), { kind: "compact-picker" });
  assert.deepEqual(routeComposerText("/compact keep the API decisions", undefined),
    { kind: "compact", choice: { style: "auto", focus: "keep the API decisions" } });
  assert.deepEqual(routeComposerText("/compact Remote keep tests", undefined),
    { kind: "compact", choice: { style: "remote", focus: "keep tests" } });
  assert.deepEqual(routeComposerText("/compact snapcompact", undefined),
    { kind: "compact", choice: { style: "snapcompact" } });
  assert.deepEqual(routeComposerText("/compact handoff keep tests", undefined),
    { kind: "compact", choice: { style: "handoff", focus: "keep tests" } });
  const invalid = routeComposerText("/compact snapcompact keep tests", undefined);
  assert.equal(invalid.kind, "invalid-compaction");
  assert.match(invalid.message, /doesn’t accept focus/);
  assert.deepEqual(routeComposerText("/shake images", undefined),
    { kind: "compact", choice: { style: "shake", shake: "images" } });
  assert.deepEqual(routeComposerText("/handoff keep tests", undefined),
    { kind: "command", name: "handoff" });
  assert.equal(routeComposerText("/compact soft", catalogue, true).kind, "prompt");
});

test("only summary styles send focus; Shake uses its own command", () => {
  for (const style of ["remote", "handoff", "soft"]) {
    assert.equal(compactionCommand(compactionChoice(style, " keep the tests ", "thinking")),
      `/compact ${style} keep the tests`);
  }
  assert.equal(compactionCommand(compactionChoice("snapcompact", "inherited focus", "images")), "/compact snapcompact");
  assert.equal(compactionCommand(compactionChoice("shake", "inherited focus", "thinking")), "/shake thinking");
  assert.deepEqual(compactionChoice("auto", " keep the tests ", "elide"), { style: "auto", focus: "keep the tests" });
});

test("a plugin prompt sends messages only, by one rule on both send routes", () => {
  const withNative = [...catalogue, ...TUI_ONLY_COMMANDS, { name: "plan", native: true, source: "builtin" }];
  const open = { kind: "open", commands: withNative };
  const notOpen = { kind: "not-open" };
  for (const target of [open, notOpen]) {
    // Shell commands, however they are indented: that is session.bash.
    for (const text of ["!touch x", "   !touch x", "!!ls", "\n!ls"]) assert.match(pluginPromptRefusal(text, target), /session\.bash/, text);
    assert.equal(pluginPromptRefusal("hello", target), null);
    assert.equal(pluginPromptRefusal("see /tmp/x and !this", target), null, "a command only leads");
  }
  // The open conversation: sheets, app screens and builtins are refused whatever the spacing.
  for (const text of ["/btw why", " /btw why", "/next", "/next prove it", "/goal ship it", "/plan on", "/plan", "/settings", "/tree", " /new"]) {
    assert.match(pluginPromptRefusal(text, open), /open app screens/, text);
  }
  assert.match(pluginPromptRefusal("/compact keep tests", open), /session\.rpc/);
  // Skills, templates and extension commands are messages omp expands.
  assert.equal(pluginPromptRefusal("/review the diff", open), null);
  // Not open: no catalogue, so every slash command, indented or not.
  for (const text of ["/btw why", " /btw why", "/review the diff"]) {
    assert.match(pluginPromptRefusal(text, notOpen), /Open the conversation/, text);
  }
});

// omp 19.8.9's RPC catalogue lists /goal, /plan and more /compact modes.
const listed = [
  { name: "compact", source: "builtin", subcommands: [{ name: "remote" }, { name: "smolscan" }] },
  { name: "goal", source: "builtin", description: "Toggle goal mode", subcommands: [{ name: "pause" }, { name: "budget" }] },
];

test("/goal verbs act on the goal; everything else names one", () => {
  for (const op of ["show", "pause", "resume", "drop"]) {
    assert.deepEqual(routeComposerText(`/goal ${op}`, catalogue), { kind: "goal-op", op });
  }
  assert.deepEqual(routeComposerText("/goal pause the pipeline when idle", catalogue), { kind: "goal", objective: "pause the pipeline when idle" });
  assert.deepEqual(routeComposerText("/goal set ship it", catalogue), { kind: "goal", objective: "ship it" });
  assert.deepEqual(routeComposerText("/goal budget 50000", listed), { kind: "command", name: "goal" });
  assert.equal(routeComposerText("/goal budget 50000", catalogue).kind, "invalid-goal", "an omp without the text command cannot change it");
  assert.match(pluginPromptRefusal("/goal drop", { kind: "open", commands: listed }), /app screens/);
});

test("the goal row stays the phone's sheet when omp lists its own", () => {
  const goal = buildComposerCommands(listed, false).filter((command) => command.name === "goal");
  assert.equal(goal.length, 1);
  assert.equal(goal[0].picker, "goal");
  assert.equal(goal[0].shape, "pick");
  assert.deepEqual(routeComposerText("/goal budget 5", buildComposerCommands(listed, false)), { kind: "command", name: "goal" });
});

test("a newer compaction style is a style only where omp lists it", () => {
  assert.deepEqual(routeComposerText("/compact smolscan keep the API", listed), { kind: "compact", choice: { style: "smolscan", focus: "keep the API" } });
  assert.equal(compactionCommand({ style: "smolscan", focus: "keep the API" }), "/compact smolscan keep the API");
  assert.deepEqual(routeComposerText("/compact spotlight the auth work", listed), { kind: "compact", choice: { style: "auto", focus: "spotlight the auth work" } });
  assert.equal(routeComposerText("/compact smolscan", undefined).kind, "invalid-compaction", "never guess before the catalogue loads");
  assert.deepEqual(routeComposerText("/compact smolscan", catalogue), { kind: "compact", choice: { style: "auto", focus: "smolscan" } });
});

test('/live starts a call and never reaches the agent as text', () => {
  assert.deepEqual(routeComposerText(' /LIVE ', undefined), { kind: 'call' });
  assert.equal(routeComposerText('/live why did it fail', []).kind, 'invalid-call', 'the words would be lost');
  assert.equal(routeComposerText('/live', [], true).kind, 'invalid-call', 'so would a photo');
  assert.equal(routeComposerText('/lively', []).kind, 'prompt');
  assert.match(pluginPromptRefusal('/live', { kind: 'open', commands: [] }), /cannot run/, 'a plugin never opens the microphone');
  const rows = buildComposerCommands(catalogue, false);
  assert.equal(rows.filter((row) => row.name === 'live').length, 1);
  for (const typed of ['li', 'live']) {
    const ranked = rankSlashMatches(rows, typed);
    assert.equal(ranked.items[0].name, 'live', typed);
    assert.equal(ranked.autoPick, true, typed);
  }
  assert.ok(rankSlashMatches(rows, 'call').items.some((row) => row.name === 'live'), 'found by what it does');
});

test('a terminal-only omp command is refused, never sent as a message', () => {
  for (const text of ['/pause', '/schedule 2h run the tests', '/secrets add KEY value', '/status']) {
    const route = routeComposerText(text, []);
    assert.equal(route.kind, 'terminal-only', text);
    assert.match(route.message, /only works in omp’s terminal/);
  }
  // The computer's own command, skill or template with that name still wins.
  assert.equal(routeComposerText('/pause', [{ name: 'pause', source: 'extension' }]).kind, 'prompt');
  assert.equal(routeComposerText('/status', [{ name: 'status', source: 'prompt' }]).kind, 'prompt');
  assert.equal(routeComposerText('/unknown-thing', []).kind, 'prompt');
  assert.equal(routeComposerText('Explain /pause', []).kind, 'prompt');
  assert.equal(routeComposerText('/pause', [], true).kind, 'prompt', 'a photo makes it a message');
});
