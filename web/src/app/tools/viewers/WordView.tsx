import { Fragment, useEffect, useState, type ReactNode } from "react";

import { PassageComments } from "@/app/comments/PassageComments";
import { cn } from "@/lib/utils";
import type { DocBlock, DocImage, DocInline, DocParagraph, WordDocument } from "./docx";
import { PictureView } from "./PictureView";

// The sizes a Markdown document's headings have (parts/prose.ts).
const HEADING = ["", "text-[1.25rem] leading-7 font-semibold", "text-[1.125rem] leading-[1.625rem] font-semibold", "text-body font-semibold", "text-ui font-semibold", "text-ui font-semibold", "text-ui font-semibold"];

/** A Word document reflowed to the phone's width. See `docx.ts` for what is left out. */
export function WordView({ document }: { document: WordDocument }) {
  return (
    <div className="space-y-3 text-body [overflow-wrap:anywhere] select-text" data-testid="file-word">
      <PassageComments><div className="space-y-3"><Blocks blocks={document.blocks} document={document} /></div></PassageComments>
      {document.blocks.length === 0 ? <p className="py-6 text-center text-ui text-muted-foreground">This document is empty.</p> : null}
      {document.cut ? <p className="text-meta text-muted-foreground">The document goes on. Open it in another app to read the rest.</p> : null}
    </div>
  );
}

function Blocks({ blocks, document }: { blocks: readonly DocBlock[]; document: WordDocument }) {
  return blocks.map((block, index) => (block.kind === "paragraph"
    ? <Paragraph key={index} block={block} document={document} />
    : (
      <div key={index} className="overflow-x-auto rounded-lg border border-hairline [overscroll-behavior-x:contain]" data-swipe-ignore>
        <table className="w-full border-collapse text-ui">
          <tbody>
            {block.rows.map((row, at) => (
              <tr key={at} className="border-b border-hairline last:border-b-0">
                {row.cells.map((cell, column) => {
                  const Cell = row.header ? "th" : "td";
                  return (
                    <Cell key={column} colSpan={cell.colSpan} rowSpan={cell.rowSpan}
                      className={cn("min-w-20 space-y-1 border-r border-hairline px-3 py-2 text-start align-top last:border-r-0", row.header && "bg-surface-2 font-medium")}>
                      <Blocks blocks={cell.blocks} document={document} />
                    </Cell>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )));
}

function Paragraph({ block, document }: { block: DocParagraph; document: WordDocument }) {
  const className = cn(
    "whitespace-pre-wrap",
    block.heading ? cn(HEADING[block.heading], "pt-2") : null,
    block.align === "center" && "text-center",
    block.align === "end" && "text-end",
  );
  const content = <Inline content={block.content} document={document} />;
  const Tag = (block.heading ? `h${block.heading}` : "p") as "p";
  if (!block.marker) return <Tag className={className}>{content}</Tag>;
  return (
    <div className="flex gap-2" style={{ paddingInlineStart: `${block.depth * 1.25}rem` }}>
      <span aria-hidden className={cn("min-w-5 shrink-0 text-end tabular-nums text-muted-foreground", block.heading && HEADING[block.heading])}>{block.marker}</span>
      <Tag className={cn(className, "min-w-0 flex-1", block.heading && "pt-0")}>{content}</Tag>
    </div>
  );
}

function Inline({ content, document }: { content: readonly DocInline[]; document: WordDocument }) {
  return content.map((part, index) => {
    if (part.kind === "image") return <DocumentImage key={index} image={part} document={document} />;
    let text: ReactNode = part.text;
    if (part.raised === "super") text = <sup>{text}</sup>;
    if (part.raised === "sub") text = <sub>{text}</sub>;
    if (part.bold) text = <strong className="font-semibold">{text}</strong>;
    if (part.italic) text = <em>{text}</em>;
    if (part.underline && !part.href) text = <u>{text}</u>;
    if (part.strike) text = <s>{text}</s>;
    if (part.href) text = <a href={part.href} target="_blank" rel="noopener noreferrer" className="underline decoration-primary/30 underline-offset-2">{text}</a>;
    return <Fragment key={index}>{text}</Fragment>;
  });
}

function DocumentImage({ image, document }: { image: DocImage; document: WordDocument }) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const found = document.image(image.part);
  useEffect(() => {
    if (found) setBlob(new Blob([found.bytes as BlobPart], { type: found.mime }));
    // The bytes belong to the parsed document, which never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document, image.part]);
  // Windows metafiles and the like: no browser draws them.
  if (!found) return <span className="text-meta text-muted-foreground">[Picture in a format this device can’t show]</span>;
  return blob ? <PictureView blob={blob} name={image.alt || "Picture"} width={image.width} part={image.part} /> : null;
}
