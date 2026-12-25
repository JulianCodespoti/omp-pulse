import { Fragment, type JSX, type ReactNode } from "react";

import { filePathFromHref, pageLinkFromHref } from "../../domain/page-link";
import type { AskSpan } from "../../runtime/ask-content";
import { isSessionResource, PageLinkButton, SessionResourceLink, usePageOpener } from "../parts/SessionResources";
import { LinkedText } from "../ui/LinkedText";

const URL_RE = /(https?:\/\/[^\s<>"')\]]+)/gi;
/** `out/sheet.png` in code: a file to look at. A bare name, or a command, is not. */
const CODE_FILE_RE = /^[^\s]*[\\/][^\s\\/]+\.[a-z0-9]{1,10}$/i;

/** What `href` opens: a page or a file on the computer, or the browser. */
function AskLink({ href, children }: { href: string; children: ReactNode }): JSX.Element {
  const openPage = usePageOpener();
  if (isSessionResource(href)) return <span className="text-primary-text"><SessionResourceLink uri={href}>{children}</SessionResourceLink></span>;
  const page = openPage ? pageLinkFromHref(href) : null;
  if (page) return <span className="text-primary-text"><PageLinkButton page={page}>{children}</PageLinkButton></span>;
  const file = filePathFromHref(href);
  if (file) return openPage ? <span className="text-primary-text"><SessionResourceLink uri={file}>{children}</SessionResourceLink></span> : <>{children}</>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="ask-link"
      className="text-primary-text underline underline-offset-4 [overflow-wrap:anywhere]"
    >
      {children}
    </a>
  );
}

/** Text whose bare addresses can be tapped, as an agent writes them: "Open https://…". */
function Linked({ text }: { text: string }): ReactNode {
  const openPage = usePageOpener();
  return text.split(URL_RE).map((part, index) => {
    if (index % 2 === 0) return part;
    const address = part.replace(/[.,;:!?]+$/, "");
    // On the phone, localhost is the phone.
    const page = openPage ? pageLinkFromHref(address) : null;
    return page
      ? <Fragment key={index}><AskLink href={address}>{address}</AskLink>{part.slice(address.length)}</Fragment>
      : <LinkedText key={index} text={part} />;
  });
}

function Span({ span, isPlain, isLiteral }: { span: AskSpan; isPlain: boolean; isLiteral: boolean }): ReactNode {
  let out: ReactNode = isPlain || isLiteral || span.code || span.href ? span.text : <Linked text={span.text} />;
  if (span.code) {
    out = (
      <code className="rounded-[0.3em] bg-foreground/[0.08] px-[0.3em] py-[0.1em] font-mono text-[0.88em] [overflow-wrap:anywhere]">
        {!isPlain && !span.href && CODE_FILE_RE.test(span.text) && filePathFromHref(span.text)
          ? <AskLink href={span.text}>{span.text}</AskLink>
          : span.text}
      </code>
    );
  }
  if (span.href && !isPlain) out = <AskLink href={span.href}>{out}</AskLink>;
  if (span.mark) out = <mark className="rounded-[0.2em] bg-warning-tint px-[0.15em] text-foreground">{out}</mark>;
  if (span.strike) out = <s className="opacity-70">{out}</s>;
  if (span.sup) out = <sup>{out}</sup>;
  if (span.sub) out = <sub>{out}</sub>;
  if (span.italic) out = <em>{out}</em>;
  if (span.bold) out = <strong className="font-semibold">{out}</strong>;
  return out;
}

/**
 * An agent's words in its own styles. `isPlain`: inside a button, where nothing
 * else can be tapped. `isLiteral`: an address in the text is only text.
 */
export function AskText({ spans, isPlain = false, isLiteral = false }: { spans: readonly AskSpan[]; isPlain?: boolean; isLiteral?: boolean }): JSX.Element {
  return (
    <span className="whitespace-pre-line break-words [overflow-wrap:anywhere]">
      {spans.map((span, index) => <Span key={index} span={span} isPlain={isPlain} isLiteral={isLiteral} />)}
    </span>
  );
}
