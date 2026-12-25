import type { JSX } from "react";

import { cn } from "@/lib/utils";

import type { AskBlock, AskCell } from "../../runtime/ask-content";
import { ImagePart } from "../parts/ImagePart";
import { SvgPreview } from "../parts/SvgPreview";
import { Notice } from "../ui/Notice";
import { AskCode } from "./AskCode";
import { AskDiagram } from "./AskDiagram";
import { AskText } from "./AskText";

/** Literal text under a picture: what it is, also when it cannot be drawn. */
function Caption({ children }: { children: string }): JSX.Element | null {
  return children ? <figcaption className="text-meta text-muted-foreground [overflow-wrap:anywhere]" data-testid="ask-caption">{children}</figcaption> : null;
}

function Table({ rows }: { rows: readonly (readonly AskCell[])[] }): JSX.Element {
  return (
    <div className="-mx-4 overflow-x-auto px-4 touch-pan-x touch-pan-y" data-testid="ask-table">
      <table className="w-full border-collapse text-ui">
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className="border-b border-hairline last:border-0">
              {row.map((cell, column) => {
                const Cell = cell.head ? "th" : "td";
                return (
                  <Cell
                    key={column}
                    colSpan={cell.columns}
                    rowSpan={cell.rows}
                    className={cn("min-w-20 py-2 pr-4 text-left align-top last:pr-0", cell.head ? "font-medium text-muted-foreground" : "text-foreground")}
                  >
                    <AskContent blocks={cell.blocks} size="ui" />
                  </Cell>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Block({ block }: { block: AskBlock }): JSX.Element | null {
  switch (block.type) {
    case "text":
      return block.heading
        ? <p role="heading" aria-level={3} className="font-semibold"><AskText spans={block.spans} /></p>
        : <p className={block.quote ? "border-l-2 border-border-subtle pl-3 text-muted-foreground" : undefined}><AskText spans={block.spans} /></p>;
    case "list": {
      const List = block.ordered ? "ol" : "ul";
      return (
        <List start={block.start} className={cn("space-y-1.5 pl-5 marker:text-muted-foreground", block.ordered ? "list-decimal" : "list-disc")}>
          {block.items.map((item, index) => <li key={index} className="pl-1"><AskContent blocks={item} /></li>)}
        </List>
      );
    }
    case "table":
      return <Table rows={block.rows} />;
    case "code":
      return <AskCode text={block.text} lang={block.lang} />;
    case "mermaid":
      return <AskDiagram source={block.source} />;
    case "image":
      return (
        <figure data-testid="ask-image">
          <ImagePart src={block.src} alt={block.alt} mimeType="" />
          <Caption>{block.alt}</Caption>
        </figure>
      );
    case "svg":
      return (
        <figure className="space-y-1" data-testid="ask-svg-figure">
          <SvgPreview
            source={block.svg}
            alt={block.label || "Picture for this question"}
            testId="ask-svg"
            fallback={(message) => <p className="rounded-lg bg-surface-2 p-3 text-meta text-muted-foreground" data-testid="ask-svg-unavailable">{message}</p>}
          />
          <Caption>{block.label}</Caption>
        </figure>
      );
    case "rule":
      return <hr className="border-hairline" />;
    case "missing":
      return <Notice tone="warning" testId="ask-missing">{block.label ? `This picture couldn't be sent to the phone: ${block.label}` : "A picture couldn't be sent to the phone."}</Notice>;
  }
}

/** What the agent wrote, in its order. Nothing in it answers the question. */
export function AskContent({ blocks, size = "body", className }: { blocks: readonly AskBlock[] | undefined; size?: "body" | "ui"; className?: string }): JSX.Element | null {
  if (!blocks?.length) return null;
  return (
    <div data-testid="ask-content" className={cn("min-w-0 select-text", size === "body" ? "space-y-3" : "space-y-1.5", className)}>
      {blocks.map((block, index) => <Block key={index} block={block} />)}
    </div>
  );
}
