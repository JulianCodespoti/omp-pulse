import type { UiTodoPhase, UiTodoTask } from "../../domain/messages";

export type TodoBatchAction = "done" | "drop" | "rm";
export type TodoAction = "start" | TodoBatchAction;

export interface TodoSelection {
  phase: number;
  task: number;
  content: string;
}

export type TodoEdit =
  | { action: "append"; content: string }
  | { action: TodoAction; selection: readonly TodoSelection[] };

export const TODO_ACTION_LABEL: Record<TodoAction, string> = {
  start: "Start",
  done: "Done",
  drop: "Drop",
  rm: "Remove",
};

/** What a task in this state can still become. A closed task reopens through `start`. */
export function todoActions(status: string): TodoAction[] {
  switch (status) {
    case "in_progress":
      return ["done", "drop", "rm"];
    case "completed":
    case "abandoned":
      return ["start", "rm"];
    default:
      return ["start", "done", "drop", "rm"];
  }
}

/** `start` on a closed task reads as reopening it. */
export function todoActionLabel(action: TodoAction, status: string): string {
  return action === "start" && (status === "completed" || status === "abandoned") ? "Reopen" : TODO_ACTION_LABEL[action];
}
type TodoEditResult = { ok: true; phases: UiTodoPhase[] } | { ok: false; error: string };

/** omp's `normalizeInProgressTask`: one task in progress, else the first pending one starts. */
function normalize(phases: UiTodoPhase[]): void {
  const tasks = phases.flatMap((phase) => phase.tasks);
  const active = tasks.filter((task) => task.status === "in_progress");
  for (const task of active.slice(1)) task.status = "pending";
  if (active.length > 0) return;
  const next = tasks.find((task) => task.status === "pending");
  if (next) next.status = "in_progress";
}

/**
 * A text selector is not a task identity. Before replacing the owner's
 * board, check that every selected row still points to a uniquely named task.
 * Only then apply the entire selection and normalise the active slot once.
 */
export function applyTodoEdit(phases: readonly UiTodoPhase[], edit: TodoEdit): TodoEditResult {
  if (edit.action === "append") return { ok: true, phases: appendTodo(phases, edit.content) };
  if (!edit.selection.length || (edit.action === "start" && edit.selection.length !== 1)) {
    return { ok: false, error: "Select the tasks you want to change." };
  }
  const counts = new Map<string, number>();
  for (const phase of phases) {
    for (const task of phase.tasks) {
      const name = task.content.toLowerCase();
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const selected = new Set<UiTodoTask>();
  for (const target of edit.selection) {
    const task = phases[target.phase]?.tasks[target.task];
    if (!task || task.content !== target.content || !todoActions(task.status).includes(edit.action)) {
      return { ok: false, error: "This task changed. Reopen Tasks before changing it." };
    }
    const name = task.content.toLowerCase();
    if (!name || name !== name.trim()) {
      return { ok: false, error: "This task cannot be selected exactly. Give it a distinct name in OMP before changing it." };
    }
    if ((counts.get(name) ?? 0) !== 1) {
      return { ok: false, error: "Several tasks have this name. Give them distinct names in OMP before changing one." };
    }
    selected.add(task);
  }

  const next = phases.map((phase) => {
    const tasks: UiTodoTask[] = [];
    for (const task of phase.tasks) {
      const picked = selected.has(task);
      if (picked && edit.action === "rm") continue;
      let status = task.status;
      if (edit.action === "start" && status === "in_progress") status = "pending";
      if (picked) {
        if (edit.action === "start") status = "in_progress";
        else if (edit.action === "done") status = "completed";
        else if (edit.action === "drop") status = "abandoned";
      }
      tasks.push({ ...task, status });
    }
    return { ...phase, tasks };
  });
  normalize(next);
  return { ok: true, phases: next };
}

/** Match `/todo append`: add to the last phase or a new "Todos" one without starting it. */
function appendTodo(phases: readonly UiTodoPhase[], content: string): UiTodoPhase[] {
  const text = content.replace(/\s+/g, " ").trim();
  const next = phases.map((phase) => ({ ...phase, tasks: [...phase.tasks] }));
  if (!text) return next;
  let phase = next.at(-1);
  if (!phase) {
    phase = { name: "Todos", tasks: [] };
    next.push(phase);
  }
  phase.tasks.push({ content: text.charAt(0).toUpperCase() + text.slice(1), status: "pending" });
  return next;
}
