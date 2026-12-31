/** Inspect learned knowledge without sending it to Director or opening a model. */
import {
  ArchiveIcon, ArrowLeftIcon, ArrowUpRightIcon, BookOpenIcon, CheckCircle2Icon, CircleXIcon,
  FileTextIcon, InfoIcon, LockKeyholeIcon, NotebookPenIcon, PencilLineIcon, PlusIcon, RefreshCwIcon,
  Settings2Icon, ShieldCheckIcon, ThumbsDownIcon, Undo2Icon, XIcon,
} from "lucide-react";
import { useState, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { relativeTime } from "../session-format";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { Row, RowGroup, SwitchRow } from "../ui/Row";
import { SearchField } from "../ui/SearchField";
import { Segmented } from "../ui/Segmented";
import { BottomSheet, ConfirmSheet } from "../ui/Sheet";
import { EventRow, Meter, Page, SectionTitle, Toolbar, type PageProps } from "./DirectorPage";
import { useDirector } from "./DirectorScope";
import { jobStanding, useDirectorJobs, useJobChange } from "./jobs";
import { useCatalogue, useLibraryChange, usePage, type Card, type Catalogue, type Detail, type Mode, type Title } from "./library";

const STATUS = { active: "Available", retired: "Withdrawn", expired: "Expired", stale: "Source changed" };
const BY = { you: "You", director: "Director", agent: "Agent", dream: "Idle review" };
const VERB = { save: "Saved", retire: "Withdrew", harmful: "Marked wrong", helpful: "Verified", restore: "Restored", promote: "Promoted" };
const MODES = [
  { value: "off", label: "Off" }, { value: "capture", label: "Capture" }, { value: "use", label: "On request" },
] as const;
const EXPLAIN = {
  off: "Pages stay on this computer. Agents can’t read or write them.",
  capture: "Agents can add pages, but can’t look up pages or chats here.",
  use: "Agents can read and update pages. Nothing goes into prompts automatically.",
};
const INPUT = "w-full min-h-11 rounded-xl bg-card px-4 py-3 text-row text-foreground outline-none placeholder:text-tertiary focus-visible:ring-2 focus-visible:ring-ring";
const folder = (page: Title) => page.project?.split(/[\\/]+/).filter(Boolean).at(-1) ?? "Computer";

function Settings({ data, close }: { data: Catalogue; close: () => void }): JSX.Element {
  const { busy, change } = useLibraryChange();
  const jobs = useDirectorJobs();
  const review = jobs.data?.jobs.find(job => job.watch?.kind === "dream");
  const control = useJobChange();
  const [confirm, setConfirm] = useState(false);
  const { mode, revision } = data.setting;
  const running = review?.state === "active";
  return (
    <BottomSheet open onOpenChange={open => { if (!open) close(); }} testId="library-settings" title="Memory settings">
      <div className="director-sheet space-y-5 pb-4">
        <section>
          <SectionTitle>Learning on this computer</SectionTitle>
          <Segmented<Mode> testId="library-mode" aria-label="Learning mode" value={mode}
            options={MODES.map(option => ({ ...option, disabled: busy }))} className="[&_button]:px-1 [&_button]:text-note"
            onChange={value => void change({ action: "mode", mode: value, revision })} />
          <p className="px-4 pt-2 text-note text-tertiary">{EXPLAIN[mode]} Restart omp for new tools.</p>
        </section>
        {mode === "use" || review ? (
          <RowGroup footer="Reviews completed work and updates pages using your model allowance.">
            <SwitchRow title="Idle review" subtitle={review ? mode !== "use" && running ? "Waiting for On request" : jobStanding(review, Date.now()) : "Daily at 03:00"}
              checked={running} disabled={!jobs.data || control.busy || (!running && mode !== "use")} switchTestId="library-review"
              onCheckedChange={() => { if (running && review) void control.change(review.id, "pause"); else setConfirm(true); }} />
            {review?.runs ? <Row title={`${review.runs} ${review.runs === 1 ? "review" : "reviews"}`} subtitle={`${(review.tokens ?? 0).toLocaleString()} tokens`}
              trailing={review.cost > 0 ? `~$${review.cost.toFixed(2)}` : null} /> : null}
          </RowGroup>
        ) : null}
        {jobs.error ? <p role="alert" className="text-note text-danger">Could not load idle review.</p> : null}
      </div>
      {confirm ? <ConfirmSheet open onOpenChange={setConfirm} title="Allow idle reviews?" tone="primary" confirmLabel="Allow review"
        description="Once a day, while agents are idle, Director can send samples of completed work from one project to its model. This uses your allowance and may cost money."
        onConfirm={() => { setConfirm(false); void control.change(review?.id ?? "", review ? "resume" : "dream"); }} /> : null}
    </BottomSheet>
  );
}

function Performance({ data, reload }: { data: Catalogue; reload: () => void }): JSX.Element {
  const { usage } = data;
  const [explain, setExplain] = useState(false);
  const rows = [
    ["Page searches", usage.searches], ["Chat searches", usage.historySearches], ["Pages and sources opened", usage.reads],
  ] as const;
  const peak = Math.max(...rows.map(([, count]) => count));
  return (
    <div className="space-y-5 tabular-nums" data-testid="library-performance">
      <section>
        <SectionTitle action={
          <div className="-mr-1.5 flex gap-3">
            <IconAction Icon={InfoIcon} label="About these counts" aria-expanded={explain} onClick={() => setExplain(!explain)} />
            <IconAction Icon={RefreshCwIcon} label="Refresh counters" onClick={reload} />
          </div>
        }>All time</SectionTitle>
        <dl className="space-y-4 rounded-xl bg-card px-4 py-4 text-ui">
          {rows.map(([label, count]) => (
            <div key={label} className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-2">
              <dt>{label}</dt>
              <dd className="contents"><span className="font-medium">{count.toLocaleString()}</span>
                <div className="col-span-2"><Meter value={count} max={peak} /></div>
              </dd>
            </div>
          ))}
          <div className="flex flex-wrap justify-between gap-1 border-t border-hairline pt-3 text-note text-tertiary">
            <dt>Data returned</dt><dd>{usage.returnedBytes.toLocaleString()} bytes</dd>
          </div>
        </dl>
        {explain ? <p className="px-4 pt-2 text-note text-tertiary">Bytes exclude tool definitions, writes and reasoning. Feedback counts revisions, not accuracy.</p> : null}
      </section>
      <RowGroup title="Feedback">
        <Row leading={<CheckCircle2Icon className="text-success" />} title="Verified" trailing={data.helpful.toLocaleString()} />
        <Row leading={<CircleXIcon className="text-warning" />} title="Marked wrong" trailing={data.harmful.toLocaleString()} />
      </RowGroup>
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
        <h2 className="text-title font-semibold">{page ? "Edit page" : "New page"}</h2>
        <Button className="ml-auto" variant="primary" data-testid="library-save" onClick={() => void save()} disabled={busy || !title.trim() || !text.trim() || bytes > 8192 || (recheck && !verified)}>Save</Button>
      </div>
      <label className="space-y-2"><span className="block px-1 text-note font-medium text-muted-foreground">Title</span>
        <input value={title} onChange={e => setTitle(e.target.value)} aria-label="Page title" maxLength={120} className={INPUT} />
      </label>
      <label className="space-y-2">
        <span className="flex items-baseline justify-between px-1 text-note font-medium text-muted-foreground">Lesson
          <span className={cn("text-meta tabular-nums", bytes > 8192 ? "text-danger" : "text-tertiary")}>{bytes.toLocaleString()}/8,192 bytes</span>
        </span>
        <textarea value={text} onChange={e => setText(e.target.value)} aria-label="Lesson" placeholder="What worked?" className={cn(INPUT, "min-h-52 resize-y leading-relaxed")} />
      </label>
      <p className="flex items-start gap-2 px-1 text-note text-tertiary"><LockKeyholeIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        {page?.project ? folder(page) : "This computer"} · 90 days · Agents can’t overwrite edits.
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
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <IconAction Icon={ArrowLeftIcon} label="Back to memory" onClick={close} />
          <div>
            <h2 className="text-title font-semibold">{shown.title}</h2>
            <p className="mt-1 text-note text-tertiary">{previous ? "Earlier version · " : state !== "active" ? `${STATUS[state]} · ` : ""}{shown.project ?? "This computer"} · {BY[shown.author]} · {relativeTime(shown.at)}</p>
            {shown.expires ? <p className="text-meta text-tertiary">Review by {new Date(shown.expires).toLocaleDateString()}</p> : null}
          </div>
        </div>
        <p className="whitespace-pre-wrap text-row leading-relaxed" data-testid="library-text">{shown.text}</p>
        {shown.basedOn.length ? <p className="text-meta text-muted-foreground">Based on revisions {shown.basedOn.join(", ")}</p> : null}
        {source && !source.includes(".pulse-director") ? <Button variant="outline" size="sm" onClick={() => director?.openChat(source)}>Source chat<ArrowUpRightIcon /></Button> : null}
      </div>
      {previous ? <div className="flex flex-wrap gap-3"><Button onClick={() => select(null)}>Current version</Button>
        {canRestore ? <Button data-testid="library-restore" variant="primary" disabled={busy} onClick={async () => { if (await change({action: "restore", id, revision, to: shown.revision})) select(null); }}>Restore</Button> : null}</div>
        : state !== "retired" ? (
          <div className="flex divide-x divide-hairline overflow-hidden rounded-xl bg-card py-2 text-meta font-medium text-muted-foreground [&>button]:flex [&>button]:min-h-12 [&>button]:flex-1 [&>button]:flex-col [&>button]:items-center [&>button]:justify-center [&>button]:gap-1.5 [&_svg]:size-[18px]">
            <button type="button" className="pressable text-primary-text" aria-label="Correct this page" onClick={edit} data-testid="library-edit">
              <PencilLineIcon aria-hidden />Edit
            </button>
            {canVerify ? (
              <button type="button" className="pressable" disabled={busy} aria-label={helpful ? "Mark as procedure" : "Verified in use"}
                onClick={() => void change({ action: helpful ? "promote" : "helpful", id, revision })}>
                <ShieldCheckIcon aria-hidden />{helpful ? "Procedure" : "Verify"}
              </button>
            ) : null}
            <button type="button" className="pressable" disabled={busy} onClick={() => void change({ action: "retire", id, revision })}>
              <ArchiveIcon aria-hidden />Withdraw
            </button>
            <button type="button" className="pressable" disabled={busy} data-testid="library-wrong" onClick={() => void change({ action: "harmful", id, revision })}>
              <ThumbsDownIcon aria-hidden />Wrong
            </button>
          </div>
        ) : <p className="text-meta text-muted-foreground">Withdrawn. Restore an earlier version below.</p>}
      {page.skill ? <p className="text-meta text-muted-foreground">Verified procedure · read only.</p> : null}
      <section>
        <SectionTitle count={versions.length}>Revisions</SectionTitle>
        <div className="rounded-xl bg-card divide-y divide-hairline overflow-hidden">
          {versions.map(v => (
            <button type="button" key={v.revision} onClick={() => select(v.revision)} data-testid={`library-revision-${v.revision}`} aria-pressed={v.revision === shown.revision}
              className="pressable flex min-h-12 w-full items-center justify-between gap-2 px-4 text-left text-note text-muted-foreground aria-pressed:bg-primary-tint aria-pressed:text-foreground aria-pressed:font-medium">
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

function PageRow({ item, open }: { item: Card; open: () => void }): JSX.Element {
  const verified = item.skill || item.helpful;
  const status = item.state !== "active" ? STATUS[item.state] : item.skill ? "Procedure" : null;
  return (
    <Row testId="library-row" onClick={open} chevron
      leading={verified ? <ShieldCheckIcon className="text-success" aria-label="Verified" /> : <FileTextIcon className="text-tertiary" />}
      title={item.title}
      subtitle={<>{folder(item)}{status && ` · ${status}`} · {relativeTime(item.at)}</>}
      trailing={item.locked ? <LockKeyholeIcon className="size-4" aria-label="Protected" /> : null} />
  );
}

const ACTION = { save: NotebookPenIcon, retire: XIcon, harmful: CircleXIcon, helpful: CheckCircle2Icon, restore: Undo2Icon, promote: ShieldCheckIcon };

function Activity({ item, open }: { item: Card; open: () => void }): JSX.Element {
  const Icon = ACTION[item.action];
  return (
    <EventRow marker={<Icon className={item.action === "harmful" || item.action === "retire" ? "text-warning" : "text-primary-text"} />}>
      <button className="pressable flex min-h-11 w-full flex-col gap-1 rounded-sm text-left" type="button" data-testid="library-row" onClick={open}>
        <span className="flex w-full items-baseline gap-2 text-note text-tertiary">
          <span>{VERB[item.action]} · {BY[item.author]}</span>
          <span className="ml-auto shrink-0 tabular-nums">{relativeTime(item.at)}</span>
        </span>
        <span className="line-clamp-2 text-row">{item.title}</span>
      </button>
    </EventRow>
  );
}

const VIEWS = ["Knowledge", "Activity", "Performance"].map(value => ({ value, label: value }));

export function LibraryPage({ active, toolbar }: PageProps): JSX.Element {
  const [tab, setTab] = useState("Knowledge");
  const [query, setQuery] = useState("");
  const [id, select] = useState<number | null>(null);
  const [withdrawn, showWithdrawn] = useState(false);
  const [settings, setSettings] = useState(false);
  const catalogue = useCatalogue(active);
  const { data } = catalogue;
  if (id) return <OpenPage id={id} active={active} close={() => select(null)} />;
  if (id === 0) return <Page testId="director-library" read={catalogue}><Editor close={() => select(null)} /></Page>;
  const items = data?.pages.filter(item => (item.state !== "active") === withdrawn && `${item.project ?? "computer"} ${item.title}`.toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  const activity = tab === "Activity";
  const rows = activity ? data?.activity ?? [] : items;
  return (
    <Page testId="director-library" read={catalogue}>
      <Toolbar host={toolbar}>
        <IconAction Icon={Settings2Icon} label="Memory settings" data-testid="library-configure" onClick={() => setSettings(true)} />
        <IconAction Icon={PlusIcon} label="Add a page" tone="accent" data-testid="library-add" onClick={() => select(0)} />
      </Toolbar>
      <Segmented testId="library-tab" aria-label="Knowledge views" options={VIEWS} value={tab} onChange={setTab} className="[&_button]:px-0.5 [&_button]:text-note" />
      {data && settings ? <Settings data={data} close={() => setSettings(false)} /> : null}
      {data && (tab === "Performance" ? <Performance data={data} reload={catalogue.reload} /> : (
        <section>
          {!activity ? (
            <div className="-mt-1 mb-2 flex items-center gap-3 pr-1.5">
              <SearchField className="flex-1" value={query} onChange={setQuery} placeholder={withdrawn ? "Search archive" : "Search"} ariaLabel="Find a page or project" />
              <IconAction Icon={ArchiveIcon} label="Withdrawn or stale pages" data-testid="library-archive" aria-pressed={withdrawn}
                className="aria-pressed:bg-primary-tint aria-pressed:text-primary-text" onClick={() => showWithdrawn(!withdrawn)} />
            </div>
          ) : null}
          {!rows.length ? (
            <EmptyState testId="library-empty" icon={<BookOpenIcon />} title={activity ? "No changes yet" : withdrawn || query ? "No matching pages" : "No pages yet"} />
          ) : activity ? (
            <ol aria-label={`${data.changes} changes`} className="px-1">{rows.map(item => <Activity key={item.revision} item={item} open={() => select(item.id)} />)}</ol>
          ) : (
            <RowGroup plain>
              {rows.map(item => <PageRow key={item.revision} item={item} open={() => select(item.id)} />)}
            </RowGroup>
          )}
        </section>
      ))}
    </Page>
  );
}
