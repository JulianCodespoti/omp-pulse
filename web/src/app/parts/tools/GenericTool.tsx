"use client";

import { BotIcon } from "lucide-react";
import { Fragment, useMemo } from "react";

import { Markdown } from "@/components/markdown";
import { Row, RowGroup } from "@/app/ui/Row";

import { DiffPart, looksLikeDiff } from "../DiffPart";
import { PROSE } from "../prose";
import { AskTool } from "./AskTool";
import { ArgsDetails, DetailNote, OutputBlock } from "./OutputBlock";
import { TodoBoard } from "./TodoTool";
import { WorkflowWatch } from "./WorkflowWatch";
import { delegatedTasks, isAsk, toolKind, type ToolUiPart } from "./describe";

/** Subagent work: who was asked to do what, then what they reported, as prose. */
function TaskDetail({ part }: { part: ToolUiPart }) {
  const tasks = delegatedTasks(part.args);
  const output = part.output ?? "";
  return (
    <>
      {tasks.length ? (
        <RowGroup inset="sheet">
          {tasks.map((task, index) => (
            <Fragment key={index}>
              <Row leading={<BotIcon aria-hidden />} title={task.name || task.description || "Task"}
                subtitle={[task.agent, task.name && !task.stages.length ? task.description : ""].filter(Boolean).join(" · ") || undefined}
                testId="delegated-task" />
              {task.stages.length ? (
                <ol className="m-0 list-none space-y-2 pb-3 pl-12 pr-4">
                  {task.stages.map((stage) => (
                    <li key={stage.number} data-testid="delegated-stage">
                      <p className="m-0 text-meta font-medium text-muted-foreground">Step {stage.number}</p>
                      <p className="m-0 whitespace-pre-wrap break-words text-ui">{stage.text}</p>
                    </li>
                  ))}
                </ol>
              ) : null}
            </Fragment>
          ))}
        </RowGroup>
      ) : null}
      {output ? (
        part.state === "error"
          ? <OutputBlock text={output} failed copyLabel="Copy error" />
          : (
            <div className="flex min-w-0 flex-col">
              <div className={PROSE} data-testid="task-report">
                <Markdown>{output}</Markdown>
              </div>
            </div>
          )
      ) : null}
    </>
  );
}

/** Any other call: its result as one mono block (or a diff), arguments behind Details. */
export function GenericTool({ part }: { part: ToolUiPart }) {
  const kind = toolKind(part.name);
  const output = part.output ?? "";
  const failed = part.state === "error";
  const presentation = part.presentation;
  // Output can be megabytes: sniff it once per output, not on every render of an open detail.
  const isDiff = useMemo(() => !failed && !!output && looksLikeDiff(output), [failed, output]);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {presentation?.kind === "ask-timeout" ? (
        <p data-testid="ask-timeout" className="m-0 text-meta text-warning">
          {presentation.outcome === "submitted" ? "Answers were auto-submitted at the deadline." : "The deadline passed without submitting answers."}
        </p>
      ) : null}
      {isAsk(part) ? (
        <AskTool part={part} />
      ) : kind === "task" ? (
        <TaskDetail part={part} />
      ) : presentation?.kind === "workflow" ? (
        <>
          <WorkflowWatch watch={presentation.watch} />
          {output ? (
            <details className="min-w-0">
              <summary className="cursor-pointer py-2 text-meta text-muted-foreground">Recorded output</summary>
              <OutputBlock text={output} failed={failed} copyLabel={failed ? "Copy error" : "Copy output"} />
            </details>
          ) : null}
        </>
      ) : kind === "todo" && part.todo?.length ? (
        <TodoBoard phases={part.todo} />
      ) : isDiff ? (
        <DiffPart text={output} />
      ) : output ? (
        <OutputBlock text={output} failed={failed} copyLabel={failed ? "Copy error" : "Copy output"} />
      ) : null}
      {part.pruned ? <DetailNote>Output removed from the transcript to save space.</DetailNote> : null}
      {isAsk(part) ? null : <ArgsDetails args={part.args} />}
    </div>
  );
}
