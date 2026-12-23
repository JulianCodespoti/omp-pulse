# omp administration from the phone

omp's RPC protocol has no commands to read or change its settings, agents, model
roles, plugins or skills. The phone's Settings pages (omp settings, Agents and roles,
Plugins, Skills) and the session sheet's Jobs and MCP panels therefore go through
`/api/omp/*` (`src/server/http/omp_admin.rs`), which drives omp's own CLI and slash
commands so omp stays the only writer of its files. Pulse never edits `config.yml`,
agent definitions, `mcp.json` or plugin manifests itself.

## How each surface reaches omp

| Surface | Read | Write |
|---|---|---|
| Settings | `omp config list --json` for an allowlisted set of keys, each with a schema and the layer it comes from (`src/omp/admin/config.rs`) | `omp config set` / `reset`, validated against the schema first; writes to one key are serialised so two phones cannot interleave a read-merge-write of a record setting |
| Agents | bundled definitions from `omp agents unpack --dir <temp> --json` (cached per omp binary), plus user, project and npm/link plugin `agents/*.md` frontmatter (`src/omp/admin/agents.rs`, bounded by `frontmatter.rs`) | `task.agentModelOverrides` / `task.disabledAgents` through `omp config set` |
| Model roles | `modelRoles` | global: `omp config set`; project: omp's native `setProjectModelRole` in an isolated child (below) |
| Plugins | `omp plugin list --json` | `omp plugin enable/disable [--scope user\|project]`, `omp plugin features <name> --enable/--disable <feature>` |
| Skills | `omp skill list --json` (enabled rows) joined with the skill files omp discovers, so disabled skills stay actionable | `skills.*` settings |
| Jobs and services | `omp ps --json [--dir <cwd>]`, `omp ps logs` (bounded, escape-stripped) | `omp ps stop/kill/restart` |
| MCP servers | `/mcp list` through the session's sole owner (daemon child or linked desktop owner) | `/mcp enable/disable/test/reload/reauth`, both through the same dispatcher `/api/command` uses (`run_slash_command` in `src/server/http/control.rs`) |
| Plan limits | `omp usage --json`, cut down to what a meter needs (`src/omp/admin/usage.rs`). It takes no agent slot: limits matter most when every slot is in use | — |
| Models for pickers | `/api/omp/models?cwd=`: the session-less catalogue child, so a fresh install needs no open conversation | — |

The runner (`src/omp/admin/runner.rs`) runs omp with an argument vector (no shell), a
timeout and bounded output, through the same process helper provider sign-in uses, so
phone mode reaches the guest's omp the same way. Failures carry omp's own message.

## Scope: all projects or this project

omp 19.1 has a generic project-layer reader but no generic project writer: the CLI's
`config set` always writes the global layer, and the only native project writes are
model roles (`setProjectModelRole`/`clearProjectModelRole`, persisted by
`#saveProjectNow`) and marketplace plugins (`--scope project`). So every setting,
agent override and skill is global; project values are shown read-only with their
source, and a project write returns `project_scope_unsupported`. The schema and the
agents payload say per item whether project scope applies (`projectScope`).

Project roles are written in-process by omp: the daemon starts an ephemeral child for
that cwd with `OMP_PULSE_PROJECT_ROLES=1`, and only that child's copy of the managed
extension registers the private writer control. `/api/command` refuses any `/pulse-*`
text, so no ordinary session can reach it.

## The settings catalogue

The settings page shows the keys in `src/omp/admin/omp_settings_catalog.json` that the
running omp also reports, and refuses enum values the catalogue lacks. After an omp
release, `node scripts/omp/settings-catalog.mjs --check --omp <binary>` lists what is
new and `--write` adds it from that omp's own registry. Settings that omp keeps out of
its settings panel, credentials and the few keys in the script's `LEFT_OUT` stay off
the phone. Keys an omp has dropped are kept for the older versions that still have
them. The weekly compatibility workflow warns when the newest omp has more.

## Roles

Reads need `control`: lists can show command lines, project configuration and logs.
Writes to settings, agents, roles, plugins and skills need `admin`; stopping or
restarting a job and MCP actions need `control`, which can already reach both through
the session command route. See [SECURITY.md](../../SECURITY.md).

## Session controls that are not configuration

The session settings sheet's compaction styles, spending caps, Advisor, Prewalk and
cache warming act on one conversation:

- **Compaction.** Auto (with or without focus) uses the typed RPC `compact`, which
  reports completion. Named styles send `/compact
  <remote|snapcompact|handoff|soft|smolscan|spotlight> [focus]` or `/shake <elide|images|thinking>`; their acknowledgement is not
  completion, so the pill stays pending until omp's own completion signal or a newly
  committed compaction entry arrives. Snapcompact takes no focus text. Smolscan
  and Spotlight are offered, and read as styles rather than focus, only when the
  session's own `/compact` lists them. A desktop link
  that predates mode support offers Auto only.
- **Spending caps.** Warn at and Stop at (USD) are runtime-only overrides of omp's
  `session.warnCost` / `session.maxCost`, applied by the managed extension through
  omp's typed settings handles and restored when the owner changes conversation.
  Defaults for all conversations are the same keys through `omp config set`. A turn
  that stops at the cap carries `prompt_result.error.code: "cost_cap"`; the receipt
  keeps that code and the phone points at Spending caps instead of offering a retry.
- **Advisor and Prewalk** use `/advisor on|off|status` and `/prewalk [<model>]|off`; on
  a desktop-owned session they ride one closed `session_command` link method.
- **Cache warming** uses the allowlisted `set_cache_warming`.
