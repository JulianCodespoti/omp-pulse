import type { UiToolCommand } from "@/domain/messages";
import { cn } from "@/lib/utils";

import { ArgsDetails } from "./OutputBlock";
import { WorkflowWatch } from "./WorkflowWatch";
import { toolCommandLabel } from "./describe";

/** The wire records individual invocations, but their stdout remains the shell's output. */
export function ToolCommandCards({ commands }: { commands: readonly UiToolCommand[] }) {
  return (
    <ul aria-label="Tool commands" className="m-0 flex list-none flex-col divide-y divide-hairline p-0">
      {commands.map((command, index) => (
        <li key={`${index}:${command.name}:${command.mode}`} data-testid="bash-tool-command" className="flex min-w-0 flex-col gap-2 py-2">
          <div className="flex min-w-0 items-baseline gap-2 text-ui">
            <span className="min-w-0 flex-1 break-words">{toolCommandLabel(command.name)}</span>
            {command.mode === "help" ? <span className="text-meta text-tertiary">Help</span> : null}
            {command.exitCode !== undefined ? (
              <span className={cn("shrink-0 text-meta tabular-nums", command.exitCode === 0 ? "text-tertiary" : "text-danger")}>
                exit {command.exitCode}
              </span>
            ) : null}
          </div>
          {command.workflow ? <WorkflowWatch watch={command.workflow} /> : null}
          <ArgsDetails args={command.args} />
        </li>
      ))}
    </ul>
  );
}
