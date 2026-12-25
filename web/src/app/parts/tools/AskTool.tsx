"use client";

import { useEffect, useState, type JSX } from "react";

import { isJsonObject } from "../../../domain/protocol";
import { readPairingToken } from "../../../platform/browser-storage";
import type { AskContent } from "../../../runtime/extension-dialogs";
import { DaemonApi } from "../../../runtime/rpc-client";
import { AskRecord } from "../../ask/AskRecord";
import { DetailNote, OutputBlock } from "./OutputBlock";
import { askAnswers, type ToolUiPart } from "./describe";

/**
 * A question of the transcript, as it was asked. WHY not its arguments: an
 * agent asks in HTML, and that is what this row used to show.
 */
export function AskTool({ part }: { part: ToolUiPart }): JSX.Element {
  const args = isJsonObject(part.args) ? part.args : typeof part.args === "string" ? { html: part.args } : null;
  const key = args ? JSON.stringify([args.html, args.questions]) : null;
  const [read, setRead] = useState<{ key: string; ask: AskContent | null; error?: string } | null>(null);
  useEffect(() => {
    if (key === null) return;
    const controller = new AbortController();
    const [html, questions] = JSON.parse(key) as [unknown, unknown];
    new DaemonApi(readPairingToken()).readAsk({ ...(html ? { html } : {}), ...(questions ? { questions } : {}) }, controller.signal)
      .then((ask) => setRead({ key, ask }))
      .catch(() => { if (!controller.signal.aborted) setRead({ key, ask: null, error: "The computer couldn't be reached to show the whole question." }); });
    return () => controller.abort();
  }, [key]);
  const current = read?.key === key ? read : null;
  const answers = askAnswers(part);
  if (current?.ask) {
    return (
      <>
        <AskRecord asked={current.ask} answers={answers?.map((entry) => entry.answer)} />
        {!answers && part.output && part.state !== "running" ? <OutputBlock text={part.output} failed={part.state === "error"} copyLabel="Copy answer" /> : null}
      </>
    );
  }
  return (
    <>
      {!current && key !== null ? <DetailNote>Loading the question…</DetailNote> : null}
      {current?.error ? <DetailNote>{current.error}</DetailNote> : null}
      {answers?.length ? answers.map((entry, index) => (
        <p key={index} className="m-0 whitespace-pre-wrap break-words text-body"><span className="font-semibold">{entry.question}</span><br />{entry.answer || "Left blank"}</p>
      )) : part.output ? <OutputBlock text={part.output} failed={part.state === "error"} copyLabel="Copy answer" /> : null}
    </>
  );
}
