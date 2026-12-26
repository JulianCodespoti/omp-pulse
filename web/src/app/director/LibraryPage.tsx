/** Inspect learned knowledge without sending it to Director or opening a model. */
import { ArrowLeftIcon, ArrowUpRightIcon, BookOpenIcon, ChevronRightIcon, LockKeyholeIcon, PlusIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { useState, type JSX } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { relativeTime } from "../session-format";
import { ConfirmSheet, SectionLabel } from "../ui/Sheet";
import { Page } from "./DirectorPage";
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
const INPUT = "w-full min-h-11 rounded-xl bg-surface-2 px-3 py-2 text-ui text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring";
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
    <section className="flex flex-col gap-2" data-testid="library-settings">
      <SectionLabel>Learning on this computer</SectionLabel>
      <div className="flex gap-1 rounded-full bg-surface-2 p-1">
        {(Object.keys(MODES) as Mode[]).map(value => (
          <button key={value} type="button" aria-pressed={mode === value} disabled={busy} data-testid={`library-mode-${value}`}
            className={cn("min-h-11 flex-1 rounded-full text-meta", mode === value ? "bg-surface-3 font-medium text-foreground" : "text-muted-foreground")}
            onClick={() => { if (mode !== value) void change({ action: "mode", mode: value, revision }); }}>{MODES[value]}</button>
        ))}
      </div>
      <p className="text-meta text-muted-foreground">{EXPLAIN[mode]} New tools appear when omp next starts.</p>
      {mode === "use" || review ? (
        <div className="mt-2 flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-ui text-foreground">Idle review</h3>
              <p className="text-meta text-tertiary">{review ? mode !== "use" && running ? "Waiting for On request" : jobStanding(review, Date.now()) : "Off · Daily at 03:00"}</p>
            </div>
            <Button size="sm" variant="outline" disabled={!jobs.data || control.busy || (!running && mode !== "use")} data-testid="library-review"
              onClick={() => { if (running && review) void control.change(review.id, "pause"); else setConfirm(true); }}>
              {running ? "Pause" : review ? "Resume" : "Turn on"}
            </Button>
          </div>
          <p className="text-meta text-muted-foreground">Director checks a sample of completed work and can revise pages. Uses model allowance.</p>
          {review?.runs ? <p className="text-meta text-tertiary">{review.runs} reviews · {(review.tokens ?? 0).toLocaleString()} tokens{review.cost > 0 ? ` · $${review.cost.toFixed(2)} estimated` : ""}</p> : null}
        </div>
      ) : null}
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
    ["Bytes returned by lookups", usage.returnedBytes], ["Revisions you verified", data.helpful], ["Revisions you marked wrong", data.harmful],
  ] as const;
  return (
    <section className="space-y-3" data-testid="library-performance">
      <div className="flex items-center justify-between"><SectionLabel>Since learning began</SectionLabel>
        <Button size="icon" variant="ghost" aria-label="Refresh counters" onClick={reload}><RefreshCwIcon /></Button></div>
      <dl className="space-y-3">{rows.map(([label, count]) => (
        <div key={label} className="flex justify-between gap-3 text-ui"><dt>{label}</dt><dd className="font-medium tabular-nums">{count.toLocaleString()}</dd></div>
      ))}</dl>
      <p className="text-meta text-muted-foreground">These are counts, not an accuracy score. Returned bytes exclude tool definitions, writes and model reasoning. Only a comparison with learning off can measure the effect on tasks.</p>
    </section>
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
    <section className="flex flex-col gap-3" data-testid="library-editor">
      <SectionLabel>{page ? "Correct this page" : "New computer-wide page"}</SectionLabel>
      <input value={title} onChange={e => setTitle(e.target.value)} aria-label="Page title" placeholder="Topic / short title" maxLength={120} className={INPUT} />
      <textarea value={text} onChange={e => setText(e.target.value)} aria-label="Lesson" placeholder="When to use it, what worked and how to check it" className={cn(INPUT, "min-h-44 resize-y")} />
      <p className="text-meta text-muted-foreground">{bytes.toLocaleString()}/8,192 bytes · Available for 90 days. Agents cannot overwrite your changes.</p>
      {recheck ? <label className="flex min-h-11 items-center gap-2 text-meta"><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)} />I checked this independently. Remove outdated references.</label> : null}
      <div className="flex justify-end gap-2"><Button variant="ghost" onClick={close}>Cancel</Button>
        <Button variant="primary" data-testid="library-save" onClick={() => void save()} disabled={busy || !title.trim() || !text.trim() || bytes > 8192 || (recheck && !verified)}>Save</Button></div>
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
  const canRestore = previous && !["retire", "harmful"].includes(shown.action) && (!shown.expires || shown.expires > Date.now());
  return (
    <div className="space-y-5 [overflow-wrap:anywhere]" data-testid="library-detail">
      <button type="button" onClick={close} className="flex min-h-11 items-center gap-1 text-ui text-muted-foreground"><ArrowLeftIcon className="size-4" />Knowledge</button>
      <div><h2 className="text-heading font-medium">{shown.title}</h2>
        <p className="mt-1 text-meta text-muted-foreground">{shown.project ?? "This computer"}</p>
        <p className="text-meta text-muted-foreground">{previous ? "Earlier version" : STATUS[state]} · {BY[shown.author]} · {relativeTime(shown.at)}</p>
        {shown.expires ? <p className="text-meta text-tertiary">Review by {new Date(shown.expires).toLocaleDateString()}</p> : null}
      </div>
      <p className="whitespace-pre-wrap text-ui leading-relaxed" data-testid="library-text">{shown.text}</p>
      {shown.basedOn.length ? <p className="text-meta text-muted-foreground">Based on revisions {shown.basedOn.join(", ")}</p> : null}
      {source && !source.includes(".pulse-director") ? <Button variant="outline" size="sm" onClick={() => director?.openChat(source)}>Open source chat<ArrowUpRightIcon /></Button> : null}
      {previous ? <div className="flex flex-wrap gap-3"><Button onClick={() => select(null)}>Current version</Button>
        {canRestore ? <Button data-testid="library-restore" variant="primary" disabled={busy} onClick={async () => { if (await change({action: "restore", id, revision, to: shown.revision})) select(null); }}>Restore</Button> : null}</div>
        : state !== "retired" ? (
          <div className="flex flex-wrap gap-2">
            <Button onClick={edit} data-testid="library-edit">Correct</Button>
            {state === "active" && !page.skill ? <Button disabled={busy} onClick={() => void change({action: helpful ? "promote" : "helpful", id, revision})}>{helpful ? "Mark as procedure" : "Verified in use"}</Button> : null}
            <Button variant="outline" disabled={busy} onClick={() => void change({action: "retire", id, revision})}>Withdraw</Button>
            <Button variant="ghost" className="text-danger" data-testid="library-wrong" disabled={busy} onClick={() => void change({action: "harmful", id, revision})}>Wrong</Button>
          </div>
        ) : <p className="text-meta text-muted-foreground">Hidden from agents. Choose an earlier version below to restore it.</p>}
      {page.skill ? <p className="text-meta text-muted-foreground">Verified procedure · available to read, never executed automatically.</p> : null}
      <section><SectionLabel>Revision history</SectionLabel>{versions.map(v => (
        <button type="button" key={v.revision} onClick={() => select(v.revision)} data-testid={`library-revision-${v.revision}`} aria-pressed={v === shown || v.revision === shown.revision}
          className="flex min-h-11 w-full items-center justify-between gap-2 text-left text-meta text-muted-foreground aria-pressed:text-foreground">
          <span>#{v.revision} · {VERB[v.action]} · {BY[v.author]}</span><span>{relativeTime(v.at)}</span>
        </button>
      ))}</section>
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

function Row({ item, activity, open }: { item: Card; activity: boolean; open: () => void }): JSX.Element {
  return (
    <button className="flex min-h-14 w-full items-center gap-2 py-2.5 text-left" type="button" data-testid="library-row" onClick={open}>
      <span className="min-w-0 flex-1">
        <span className="block text-ui font-medium [overflow-wrap:anywhere]">{item.title}</span>
        <span className="block truncate text-meta text-muted-foreground">{activity ? `${VERB[item.action]} · ${BY[item.author]}` : `${folder(item)} · ${item.state === "active" ? (item.skill ? "Procedure" : BY[item.author]) : STATUS[item.state]}`} · {relativeTime(item.at)}</span>
      </span>
      {item.locked ? <LockKeyholeIcon className="size-3.5 text-tertiary" aria-label="Protected" /> : null}
      <ChevronRightIcon className="size-4 text-tertiary" />
    </button>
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
      <div className="flex justify-between gap-1" aria-label="Knowledge views">
        {["Knowledge", "Activity", "Performance"].map(name => <button key={name} data-testid={`library-tab-${name}`} type="button" aria-pressed={name === tab} onClick={() => setTab(name)}
          className="min-h-11 border-b-2 border-transparent text-ui text-muted-foreground aria-pressed:border-foreground aria-pressed:font-medium aria-pressed:text-foreground">{name}</button>)}
      </div>
      {data && (tab === "Performance" ? <Performance data={data} reload={catalogue.reload} /> : (
        <>
          <section>
            {activity ? <SectionLabel>Latest changes · {data.changes} total</SectionLabel> : (
              <>
                <div className="flex items-center gap-2">
                  <label className="relative min-w-0 flex-1"><SearchIcon className="absolute left-3 top-3.5 size-4 text-tertiary" />
                    <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Find a page or project" aria-label="Find a page or project" className={cn(INPUT, "pl-9")} /></label>
                  <Button size="icon" aria-label="Add a page" data-testid="library-add" onClick={() => select(0)}><PlusIcon /></Button>
                </div>
                <div className="mt-2 flex min-h-11 items-center justify-between gap-2">
                  <SectionLabel>{withdrawn ? "Unavailable" : "Available"} · {items.length}</SectionLabel>
                  <button type="button" className="min-h-11 text-meta text-muted-foreground" onClick={() => showWithdrawn(!withdrawn)}>{withdrawn ? "Show available" : "Withdrawn or stale"}</button>
                </div>
              </>
            )}
            {rows.length ? rows.map(item => <Row key={item.revision} item={item} activity={activity} open={() => select(item.id)} />) : (
              <div data-testid="library-empty" className="flex items-center gap-3 py-4 text-meta text-muted-foreground"><BookOpenIcon className="size-5 shrink-0" />
                {activity ? "No changes yet." : withdrawn || query ? "No matching pages." : "No lessons yet. Pages are for reusable discoveries. Keep standing instructions in Rules."}</div>
            )}
          </section>
          {!activity ? <Settings active={active} data={data} /> : null}
        </>
      ))}
    </Page>
  );
}
