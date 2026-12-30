/** Inspect learned knowledge without sending it to Director or opening a model. */
import {
  ArchiveIcon, ArrowLeftIcon, ArrowUpRightIcon, BookOpenIcon, CheckCircle2Icon, ChevronRightIcon, CircleXIcon,
  FileTextIcon, HistoryIcon, LockKeyholeIcon, NotebookPenIcon, PencilLineIcon, PlusIcon, RefreshCwIcon,
  SearchIcon, ShieldCheckIcon, ThumbsDownIcon, Undo2Icon, XIcon,
} from "lucide-react";
import { useState, type JSX } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { relativeTime } from "../session-format";
import { IconAction } from "../ui/IconAction";
import { ConfirmSheet } from "../ui/Sheet";
import { EventRow, Meter, Page, SectionTitle } from "./DirectorPage";
import { useDirector } from "./DirectorScope";
import { jobStanding, useDirectorJobs, useJobChange } from "./jobs";
import { useCatalogue, useLibraryChange, usePage, type Card, type Catalogue, type Detail, type Mode, type Title } from "./library";

const STATUS = { active: "Available", retired: "Withdrawn", expired: "Expired", stale: "Source changed" };
const BY = { you: "You", director: "Director", agent: "Agent", dream: "Idle review" };
const VERB = { save: "Saved", retire: "Withdrew", harmful: "Marked wrong", helpful: "Verified", restore: "Restored", promote: "Promoted" };
const MODES = { off: "Off", capture: "Capture", use: "On request" };
const EXPLAIN = {
  off: "Agents cannot read or write here. Existing pages stay on this computer.",
  capture: "Agents can add new pages, but cannot consult them or search chats with these tools.",
  use: "Agents choose when to look up or update a lesson. No pages are added to the prompt automatically.",
};
const INPUT = "w-full min-h-11 rounded-md bg-card px-3.5 py-2.5 text-row text-foreground outline-none ring-1 ring-inset ring-hairline placeholder:text-tertiary focus-visible:ring-2 focus-visible:ring-primary-text";
const folder = (page: Title) => page.project?.split(/[\\/]+/).filter(Boolean).at(-1) ?? "Computer";

function Settings({ data, active }: { data: Catalogue; active: boolean }): JSX.Element {
  const { busy, change } = useLibraryChange();
  const jobs = useDirectorJobs(active);
  const review = jobs.data?.jobs.find(job => job.watch?.kind === "dream");
  const control = useJobChange();
  const [confirm, setConfirm] = useState(false);
  const { mode, revision } = data.setting;
  const running = review?.state === "active";
  return (
    <section data-testid="library-settings">
      <SectionTitle>Learning on this computer</SectionTitle>
      <div className="director-panel flex flex-col gap-3 p-4">
        <div className="director-segments text-note" role="group" aria-label="Learning mode">
          {(Object.keys(MODES) as Mode[]).map(value => (
            <button key={value} type="button" aria-pressed={mode === value} disabled={busy} data-testid={`library-mode-${value}`}
              onClick={() => { if (mode !== value) void change({ action: "mode", mode: value, revision }); }}>{MODES[value]}</button>
          ))}
        </div>
        <p className="text-note text-tertiary">{EXPLAIN[mode]} New tools appear when omp next starts.</p>
        {mode === "use" || review ? (
          <div className="flex flex-col gap-2 border-t border-hairline pt-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-ui font-medium">Idle review</h3>
                <p className="text-meta text-tertiary">{review ? mode !== "use" && running ? "Waiting for On request" : jobStanding(review, Date.now()) : "Off · Daily at 03:00"}</p>
              </div>
              <Switch aria-label="Idle review" checked={running} disabled={!jobs.data || control.busy || (!running && mode !== "use")} data-testid="library-review"
                onCheckedChange={() => { if (running && review) void control.change(review.id, "pause"); else setConfirm(true); }} />
            </div>
            <p className="text-meta text-muted-foreground">Director can review completed work and revise pages. This uses your model allowance.</p>
            {review?.runs ? <p className="text-meta text-tertiary">{review.runs} reviews · {(review.tokens ?? 0).toLocaleString()} tokens{review.cost > 0 ? ` · $${review.cost.toFixed(2)} estimated` : ""}</p> : null}
          </div>
        ) : null}
      </div>
      {confirm ? <ConfirmSheet open onOpenChange={setConfirm} title="Allow idle reviews?" tone="primary" confirmLabel="Allow review"
        description="Each day, if the agents are idle and work has finished, Director can send samples from one project to its model. This uses your model allowance and may cost money."
        onConfirm={() => { setConfirm(false); void control.change(review?.id ?? "", review ? "resume" : "dream"); }} /> : null}
    </section>
  );
}

function Performance({ data, reload }: { data: Catalogue; reload: () => void }): JSX.Element {
  const { usage } = data;
  const rows = [
    ["Page searches", usage.searches], ["Chat searches", usage.historySearches], ["Pages and sources opened", usage.reads],
  ] as const;
  const peak = Math.max(...rows.map(([, count]) => count));
  return (
    <div className="space-y-6" data-testid="library-performance">
      <section>
        <SectionTitle action={<IconAction Icon={RefreshCwIcon} label="Refresh counters" onClick={reload} />}>Since learning began</SectionTitle>
        <div className="director-panel director-emphasis space-y-5 p-4 tabular-nums">
          <div>
            <p className="text-large-title font-semibold tracking-tight">{usage.returnedBytes.toLocaleString()} <span className="text-title font-medium text-primary-text">bytes</span></p>
            <p className="text-note text-tertiary">Returned by lookups</p>
          </div>
          <dl className="space-y-4 border-t border-hairline pt-4">
            {rows.map(([label, count]) => (
              <div key={label} className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-2 text-ui">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="contents"><span className="font-semibold">{count.toLocaleString()}</span>
                  <div className="col-span-2"><Meter value={count} max={peak} /></div>
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </section>
      <section>
        <SectionTitle>Your feedback on revisions</SectionTitle>
        <div className="director-panel grid grid-cols-2 divide-x divide-hairline py-4 tabular-nums">
          <div className="px-4">
            <span className="flex items-center gap-2 text-note text-muted-foreground"><CheckCircle2Icon aria-hidden className="size-4 shrink-0 text-success" />Verified</span>
            <p className="mt-1 text-large-title font-semibold">{data.helpful.toLocaleString()}</p>
          </div>
          <div className="px-4">
            <span className="flex items-center gap-2 text-note text-muted-foreground"><CircleXIcon aria-hidden className="size-4 shrink-0 text-warning" />Marked wrong</span>
            <p className="mt-1 text-large-title font-semibold">{data.harmful.toLocaleString()}</p>
          </div>
        </div>
      </section>
      <p className="px-1 text-note text-tertiary">These counts don’t measure accuracy. Bytes exclude tool definitions, writes and reasoning. To measure the effect on tasks, compare runs with learning off.</p>
    </div>
  );
}

function Editor({ detail, close }: { detail?: Detail; close: () => void }): JSX.Element {
  // Keep the version the editor opened. A refresh during typing must never
  // cause the person's correction to overwrite a change they have not seen.
  const [base] = useState(detail);
  const page = base?.page;
  const [title, setTitle] = useState(page?.title ?? "");
  const [text, setText] = useState(page?.text ?? "");
  const [verified, setVerified] = useState(false);
  const { busy, change } = useLibraryChange();
  const recheck = base?.state === "stale" || base?.state === "expired";
  const bytes = new TextEncoder().encode(text).length;
  const save = async () => {
    if (await change({ action: "save", id: page?.id, revision: page?.revision, title, text, days: 90, basedOn: recheck ? [] : undefined })) close();
  };
  return (
    <section className="flex flex-col gap-4" data-testid="library-editor">
      <div className="flex items-center gap-3">
        <IconAction Icon={ArrowLeftIcon} label="Cancel" onClick={close} />
        <h2 className="text-title font-semibold">{page ? "Correct this page" : "New page"}</h2>
        <Button className="ml-auto" variant="primary" data-testid="library-save" onClick={() => void save()} disabled={busy || !title.trim() || !text.trim() || bytes > 8192 || (recheck && !verified)}>Save</Button>
      </div>
      <label className="space-y-2"><span className="block px-1 text-note font-medium text-muted-foreground">Page title</span>
        <input value={title} onChange={e => setTitle(e.target.value)} aria-label="Page title" placeholder="Topic / short title" maxLength={120} className={INPUT} />
      </label>
      <label className="space-y-2">
        <span className="flex items-baseline justify-between px-1 text-note font-medium text-muted-foreground">Lesson
          <span className={cn("text-meta tabular-nums", bytes > 8192 ? "text-danger" : "text-tertiary")}>{bytes.toLocaleString()}/8,192 bytes</span>
        </span>
        <textarea value={text} onChange={e => setText(e.target.value)} aria-label="Lesson" placeholder="When to use it, what worked and how to check it" className={cn(INPUT, "min-h-52 resize-y leading-relaxed")} />
      </label>
      <p className="flex items-start gap-2 px-1 text-note text-tertiary"><LockKeyholeIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        {page?.project ? `For ${folder(page)}` : "For this computer"} · Available for 90 days. Agents cannot overwrite your changes.
      </p>
      {recheck ? <label className="flex min-h-11 items-center gap-2 text-meta"><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)} />I checked this independently. Remove outdated references.</label> : null}
    </section>
  );
}

function Reader({ detail, close, edit }: { detail: Detail; close: () => void; edit: () => void }): JSX.Element {
  const director = useDirector();
  const { busy, change } = useLibraryChange();
  const { page, versions, state, helpful } = detail;
  const { id, revision } = page;
  const [selected, select] = useState<number | null>(null);
  const [forget, confirmForget] = useState(false);
  const shown = versions.find(version => version.revision === selected) ?? page;
  const previous = shown.revision !== revision;
  const source = shown.source?.session;
  const canVerify = state === "active" && !page.skill;
  const canRestore = previous && !["retire", "harmful"].includes(shown.action) && (!shown.expires || shown.expires > Date.now());
  return (
    <div className="space-y-4 [overflow-wrap:anywhere]" data-testid="library-detail">
      <button type="button" onClick={close} className="-mb-2 flex min-h-11 items-center gap-2 px-1 text-ui font-medium text-primary-text"><ArrowLeftIcon className="size-4" />Knowledge</button>
      <div className="director-panel space-y-4 p-4">
        <div><h2 className="text-title font-semibold">{shown.title}</h2>
          <p className="mt-2 text-note text-tertiary">{shown.project ?? "This computer"}</p>
          <p className="mt-1 text-note text-primary-text">{previous ? "Earlier version" : STATUS[state]} · {BY[shown.author]} · {relativeTime(shown.at)}</p>
          {shown.expires ? <p className="text-meta text-tertiary">Review by {new Date(shown.expires).toLocaleDateString()}</p> : null}
        </div>
        <p className="whitespace-pre-wrap border-t border-hairline pt-4 text-row leading-relaxed" data-testid="library-text">{shown.text}</p>
        {shown.basedOn.length ? <p className="text-meta text-muted-foreground">Based on revisions {shown.basedOn.join(", ")}</p> : null}
        {source && !source.includes(".pulse-director") ? <Button variant="outline" size="sm" onClick={() => director?.openChat(source)}>Open source chat<ArrowUpRightIcon /></Button> : null}
      </div>
      {previous ? <div className="flex flex-wrap gap-3"><Button onClick={() => select(null)}>Current version</Button>
        {canRestore ? <Button data-testid="library-restore" variant="primary" disabled={busy} onClick={async () => { if (await change({action: "restore", id, revision, to: shown.revision})) select(null); }}>Restore</Button> : null}</div>
        : state !== "retired" ? (
          <div className="director-panel flex divide-x divide-hairline overflow-hidden py-2 text-meta font-medium text-muted-foreground [&>button]:flex [&>button]:min-h-12 [&>button]:flex-1 [&>button]:flex-col [&>button]:items-center [&>button]:justify-center [&>button]:gap-1.5 [&_svg]:size-[18px]">
            <button type="button" className="director-row text-primary-text" aria-label="Correct this page" onClick={edit} data-testid="library-edit">
              <PencilLineIcon aria-hidden />Edit
            </button>
            {canVerify ? (
              <button type="button" className="director-row" disabled={busy} aria-label={helpful ? "Mark as procedure" : "Verified in use"}
                onClick={() => void change({ action: helpful ? "promote" : "helpful", id, revision })}>
                <ShieldCheckIcon aria-hidden />{helpful ? "Procedure" : "Verify"}
              </button>
            ) : null}
            <button type="button" className="director-row" disabled={busy} onClick={() => void change({ action: "retire", id, revision })}>
              <ArchiveIcon aria-hidden />Withdraw
            </button>
            <button type="button" className="director-row" disabled={busy} data-testid="library-wrong" onClick={() => void change({ action: "harmful", id, revision })}>
              <ThumbsDownIcon aria-hidden />Wrong
            </button>
          </div>
        ) : <p className="text-meta text-muted-foreground">Hidden from agents. Choose an earlier version below to restore it.</p>}
      {page.skill ? <p className="text-meta text-muted-foreground">Verified procedure · available to read, never executed automatically.</p> : null}
      <section>
        <SectionTitle count={versions.length}>Revision history</SectionTitle>
        <div className="director-panel divide-y divide-hairline overflow-hidden">
          {versions.map(v => (
            <button type="button" key={v.revision} onClick={() => select(v.revision)} data-testid={`library-revision-${v.revision}`} aria-pressed={v.revision === shown.revision}
              className="director-row flex min-h-12 w-full items-center justify-between gap-2 px-4 text-left text-note text-muted-foreground aria-pressed:bg-primary-tint aria-pressed:text-foreground aria-pressed:font-medium">
              <span>#{v.revision} · {VERB[v.action]} · {BY[v.author]}</span><span>{relativeTime(v.at)}</span>
            </button>
          ))}
        </div>
      </section>
      {!previous ? <Button variant="ghost" data-testid="library-forget" disabled={busy} className="text-danger" onClick={() => confirmForget(true)}>Forget permanently</Button> : null}
      {forget ? <ConfirmSheet open onOpenChange={confirmForget} busy={busy} title="Forget every version?" confirmLabel="Forget" confirmTestId="library-forget-confirm"
        description="Removes this page and its history from the notebook. A fingerprint blocks exact repeats. Chat messages are unchanged. This cannot be undone."
        onConfirm={async () => { if (await change({ action: "forget", id, revision })) close(); confirmForget(false); }} /> : null}
    </div>
  );
}

function OpenPage({ id, active, close }: { id: number; active: boolean; close: () => void }): JSX.Element {
  const detail = usePage(id, active);
  const [editing, setEditing] = useState(false);
  return <Page testId="director-library" read={detail}>
    {detail.data && (editing ? <Editor detail={detail.data} close={() => setEditing(false)} /> : <Reader detail={detail.data} close={close} edit={() => setEditing(true)} />)}
  </Page>;
}

function Row({ item, open }: { item: Card; open: () => void }): JSX.Element {
  const Icon = item.skill || item.helpful ? ShieldCheckIcon : FileTextIcon;
  return (
    <button className="director-row flex w-full items-center gap-3 px-3.5 py-3.5 text-left" type="button" data-testid="library-row" onClick={open}>
      <span className={cn("grid size-8 shrink-0 place-items-center rounded-sm", item.state !== "active" ? "bg-foreground/5 text-tertiary" : item.skill || item.helpful ? "bg-success/10 text-success" : "bg-primary-tint text-primary-text")}>
        <Icon aria-hidden className="size-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-ui font-medium">{item.title}</span>
        <span className="mt-1 block truncate text-meta text-tertiary">{folder(item)} · {item.state === "active" ? (item.skill ? "Procedure" : BY[item.author]) : STATUS[item.state]} · {relativeTime(item.at)}</span>
      </span>
      {item.locked ? <LockKeyholeIcon className="size-3.5 shrink-0 text-tertiary" aria-label="Protected" /> : null}
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
    </button>
  );
}

const ACTION = { save: NotebookPenIcon, retire: XIcon, harmful: CircleXIcon, helpful: CheckCircle2Icon, restore: Undo2Icon, promote: ShieldCheckIcon };

function Activity({ item, open }: { item: Card; open: () => void }): JSX.Element {
  const Icon = ACTION[item.action];
  return (
    <EventRow marker={<Icon className={item.action === "harmful" || item.action === "retire" ? "text-warning" : "text-primary-text"} />}>
      <button className="director-row flex w-full flex-col gap-1.5 rounded-sm px-1 text-left" type="button" data-testid="library-row" onClick={open}>
        <span className="flex min-h-8 w-full items-center gap-2 text-note text-muted-foreground">
          <span className="font-medium">{VERB[item.action]} · {BY[item.author]}</span>
          <span className="ml-auto shrink-0 text-meta tabular-nums text-tertiary">{relativeTime(item.at)}</span>
        </span>
        <span className="text-row font-medium">{item.title}</span>
        <span className="text-note text-tertiary">{folder(item)} · Revision {item.revision}</span>
      </button>
    </EventRow>
  );
}

export function LibraryPage({ active }: { active: boolean }): JSX.Element {
  const [tab, setTab] = useState("Knowledge");
  const [query, setQuery] = useState("");
  const [id, select] = useState<number | null>(null);
  const [withdrawn, showWithdrawn] = useState(false);
  const catalogue = useCatalogue(active);
  const { data } = catalogue;
  if (id) return <OpenPage id={id} active={active} close={() => select(null)} />;
  if (id === 0) return <Page testId="director-library" read={catalogue}><Editor close={() => select(null)} /></Page>;
  const items = data?.pages.filter(item => (item.state !== "active") === withdrawn && `${item.project ?? "computer"} ${item.title}`.toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  const activity = tab === "Activity";
  const rows = activity ? data?.activity ?? [] : items;
  return (
    <Page testId="director-library" read={catalogue}>
      <div className="director-segments text-note" role="group" aria-label="Knowledge views">
        {["Knowledge", "Activity", "Performance"].map(name => <button key={name} data-testid={`library-tab-${name}`} type="button" aria-pressed={name === tab} onClick={() => setTab(name)}>{name}</button>)}
      </div>
      {data && (tab === "Performance" ? <Performance data={data} reload={catalogue.reload} /> : (
        <>
          <section>
            {activity ? <SectionTitle count={data.changes}>Latest changes</SectionTitle> : (
              <>
                <div className="mb-4 flex items-center gap-3">
                  <label className="relative min-w-0 flex-1"><SearchIcon aria-hidden className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-tertiary" />
                    <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Find a page or project" aria-label="Find a page or project" className={cn(INPUT, "pl-9")} /></label>
                  <Button size="icon" variant="ghost" className="bg-primary-tint text-primary-text" aria-label="Add a page" data-testid="library-add" onClick={() => select(0)}><PlusIcon /></Button>
                </div>
                <SectionTitle count={items.length} action={
                  <button type="button" className="-my-2 flex min-h-11 items-center gap-1.5 text-note text-primary-text" onClick={() => showWithdrawn(!withdrawn)}>
                    <HistoryIcon aria-hidden className="size-3.5" />{withdrawn ? "Show available" : "Withdrawn or stale"}
                  </button>
                }>{withdrawn ? "Unavailable" : "Available"}</SectionTitle>
              </>
            )}
            {!rows.length ? (
              <div data-testid="library-empty" className="director-panel flex items-center gap-3 p-5 text-ui text-muted-foreground"><BookOpenIcon aria-hidden className="size-5 shrink-0 text-primary-text" />
                {activity ? "No changes yet." : withdrawn || query ? "No matching pages." : "No lessons yet. Save reusable discoveries here and standing instructions in Rules."}</div>
            ) : activity ? (
              <ol className="px-1">{rows.map(item => <Activity key={item.revision} item={item} open={() => select(item.id)} />)}</ol>
            ) : (
              <div className="director-panel divide-y divide-hairline overflow-hidden">
                {rows.map(item => <Row key={item.revision} item={item} open={() => select(item.id)} />)}
              </div>
            )}
          </section>
          {!activity ? <Settings active={active} data={data} /> : null}
        </>
      ))}
    </Page>
  );
}
