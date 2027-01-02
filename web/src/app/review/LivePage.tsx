import { AppWindowIcon, ChevronDownIcon, ExpandIcon, ExternalLinkIcon, MessageSquarePlusIcon, MonitorIcon, RefreshCwIcon, SquareSplitHorizontalIcon, UnplugIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type JSX, type RefObject } from "react";

import { CommentPanel } from "@/app/comments/CommentPanel";
import { showToast } from "@/app/Notices";
import { useCommentHost } from "@/app/comments/comment-host";
import { CopyButton } from "@/app/parts/CopyButton";
import { EmptyState } from "@/app/ui/EmptyState";
import { IconAction } from "@/app/ui/IconAction";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { StageAction, StageBar, STAGE_ACTION } from "@/app/ui/Stage";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuChoice, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { pageLinkFromHref, type PageLink } from "@/domain/page-link";
import { grantOf, liftFor, pageAddress } from "@/domain/page-review";
import type { Size } from "@/domain/result-comment";
import { cn } from "@/lib/utils";
import { readPairingToken } from "@/platform/browser-storage";
import { haptic } from "@/platform/haptic";
import { isNativeShell } from "@/platform/native-shell";
import { track } from "@/platform/telemetry";
import { reachesPreviews } from "@/runtime/preview-reach";
import { DaemonApi } from "@/runtime/rpc-client";
import { startVisibleInterval } from "@/runtime/visible-interval";
import { ComparedViews } from "./ComparedViews";
import { PageChannel, type PageNews } from "./page-channel";
import { usePageComments, type ComparedView } from "./use-page-comments";
import { usePreviewServers } from "./use-preview-servers";
import { useTurnRunning } from "./use-turn-running";

/** A dev server that was stopped is often started again at once. */
const KNOCK_MS = 1500;
/** A page that takes longer than this is said to be waited for. */
const SLOW_MS = 4000;
/** What a page says first may come this much later than the news that it has loaded. */
const HELLO_MS = 300;
const DESKTOP_WIDTH = 1280;

/**
 * What a page in the preview may do. An address of its own keeps a dev server's
 * page out of Pulse, so it has its storage and cookies as on the computer. An
 * HTML file shares Pulse's address and is kept out by having no origin at all.
 * Neither may ever send the window that Pulse is in somewhere else.
 */
const SANDBOX = "allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox";

interface Opened {
  url: string;
  origin: string;
  /** Where the link itself leads there. */
  entry: string;
  visit: number;
}
interface Problem { text: string; command?: string; /** The dev server is down, and may come back. */ waiting?: boolean }
const outOfReach = (origin: string): Problem => ({ text: `This device can’t reach ${origin}. A firewall on your computer may block that port.` });

const pathOf = (url: string) => { const { pathname, search, hash } = new URL(url, location.href); return pathname + search + hash; };

/** A page of this computer that runs: to use, to point at, and to compare with how it was. */
export function LivePage({ link, session, leave, onLink, onClose }: {
  link: PageLink;
  session: string | null;
  /** Set to what Back takes a step out of, while there is such a thing. */
  leave: RefObject<(() => void) | null>;
  /** Another page of the computer, from a link in this one or from the list. */
  onLink: (link: PageLink) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useCommentHost(session);
  const running = useTurnRunning(host);
  const frame = useRef<HTMLIFrameElement>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [painted, setPainted] = useState(false);
  const [channel, setChannel] = useState<PageChannel | null>(null);
  /** Counts the documents that came: each knows nothing of what was said to the last. */
  const [loads, setLoads] = useState(0);
  /** The document that takes fingers as comments. Before it does they would use the page, so it gets none. */
  const [taking, setTaking] = useState(0);
  /** What is shown is a picture or a PDF: there is no helper in it, and nothing to point at. */
  const [mute, setMute] = useState(false);
  const [path, setPath] = useState(link.kind === "port" ? link.path : "/");
  const [page, setPage] = useState<string>();
  const [wide, setWide] = useState(false);
  const visits = useRef(0);
  /** The visit on the screen: another one may be on its way. */
  const shown = useRef(0);
  /** How many documents have said hello, and how many had when one last finished loading. */
  const greetings = useRef(0);
  const settled = useRef(0);
  const asked = useRef(0);

  /** The address that shows `at`, or else where the link leads. The folder of an HTML file gets another one every time. */
  const addressOf = useCallback(async (at?: string): Promise<Omit<Opened, "visit">> => {
    const api = new DaemonApi(readPairingToken());
    if (link.kind === "port") return { ...await api.openPreview(link.port, at ?? link.path), entry: link.path };
    const { url } = await api.openFilePreview(session ?? "", link.path);
    const entry = pathOf(url);
    const to = at === undefined ? entry : grantOf(entry) + at.slice(grantOf(at).length);
    return { url: new URL(to, new URL(url, location.href)).href, origin: "null", entry };
  }, [link, session]);

  const open = useCallback(async (to?: string) => {
    const visit = ++visits.current;
    asked.current = performance.now();
    try {
      const next = await addressOf(to);
      if (visit !== visits.current) return;
      if (link.kind === "file") setPath(pathOf(next.url));
      shown.current = visit;
      settled.current = greetings.current;
      setPainted(false);
      setMute(false);
      setTaking(0);
      setProblem(null);
      setOpened({ ...next, visit });
    } catch (error) {
      if (visit !== visits.current) return;
      const code = error instanceof Error ? Reflect.get(error, "code") : undefined;
      const command = error instanceof Error ? Reflect.get(error, "command") : undefined;
      track("preview", { what: link.kind, code: typeof code === "string" ? code : "failed" });
      setProblem({
        text: humanizeDaemonError(error),
        command: typeof command === "string" ? command : undefined,
        waiting: code === "not_running",
      });
    }
  }, [link.kind, addressOf]);
  useEffect(() => {
    void open();
    return () => { visits.current++; };
  }, [open]);

  const first = opened?.entry ?? path;
  const comments = usePageComments({ host: mute ? null : host, running, session, link, first, page, path, wide, setWide, frame, channel });
  const { active, pins, activePin } = comments;
  const commentable = active && loads > 0 && taking === loads;
  const address = pageAddress(link, path, first, page);

  const hear = useEffectEvent((news: PageNews) => {
    switch (news.pulse) {
      case "hello":
        setPath(news.path);
        setPage(news.page);
        setMute(false);
        setLoads(++greetings.current);
        return;
      case "route":
        return setPath(news.path);
      case "painted":
        if (!painted) track("preview", { what: link.kind, ms: Math.round(performance.now() - asked.current) });
        return setPainted(true);
      case "ended":
        return void open(path);
      case "down":
        return setProblem({ text: "", waiting: true });
      case "open": {
        const local = pageLinkFromHref(news.url);
        if (local) return onLink(local);
        if (/^https?:\/\//.test(news.url) && navigator.userActivation?.isActive !== false) window.open(news.url, "_blank", "noopener,noreferrer");
        return;
      }
      case "commenting":
        return setTaking(loads);
      case "unable":
        if (!active) return;
        track("preview", { what: link.kind, code: "no_comments" });
        comments.leave();
        return showToast("Couldn’t start commenting. Check the connection and try again.", "warn");
    }
    // A page can say these at any time, and only while it is pointed at do they mean a finger.
    if (!commentable) return;
    switch (news.pulse) {
      case "held":
        return haptic("medium");
      case "picked":
        return void comments.choose(news.pick);
      case "pin":
        return comments.reopen(news.id);
    }
  });
  useLayoutEffect(() => {
    if (!opened || !frame.current) return;
    const made = new PageChannel(frame.current, opened.origin, (news) => hear(news));
    setChannel(made);
    return () => { made.close(); setChannel(null); };
  }, [opened]);

  // What the page should show, said again to every document that comes.
  const told = useRef(0);
  useEffect(() => {
    if (!channel || !loads) return;
    const show = () => {
      told.current = loads;
      channel.say({ pulse: "show", comment: active, pins, active: activePin });
    };
    if (active || pins.length || told.current === loads) return show();
    if (!painted) return;
    // Nothing to show yet, and nobody waits for the agent: the page comes first.
    const timer = window.setTimeout(() => {
      channel.say({ pulse: "load", draw: !isNativeShell() });
      show();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [channel, loads, painted, active, pins, activePin]);
  useEffect(() => { if (!active) setTaking(0); }, [active]);

  // A dev server that is down is knocked at until it is back, while somebody looks.
  const waiting = problem?.waiting === true;
  useEffect(() => {
    if (!waiting) return;
    // One at a time: a slow answer that was overtaken by the next question would never count.
    let knocking = false;
    return startVisibleInterval(() => {
      if (knocking) return;
      knocking = true;
      void open(path).finally(() => { knocking = false; });
    }, KNOCK_MS, { tickOnShow: true });
  }, [waiting, open, path]);

  // Every page says hello before it has loaded. What has not is a picture or a PDF, or else the
  // browser's own page about an address that it cannot reach.
  const arrived = async ({ origin, visit }: Opened) => {
    const before = settled.current;
    if (greetings.current === before) await new Promise((done) => window.setTimeout(done, HELLO_MS));
    if (visit !== shown.current) return;
    settled.current = greetings.current;
    if (greetings.current !== before) return;
    const isThere = origin === "null" || await reachesPreviews(origin);
    if (visit !== shown.current || greetings.current !== before) return;
    if (!isThere) return setProblem(outOfReach(origin));
    setMute(true);
    setPainted(true);
  };
  const [slow, setSlow] = useState(false);
  const silent = opened !== null && !painted;
  useEffect(() => {
    setSlow(false);
    if (!silent || !opened) return;
    let isOver = false;
    const timer = window.setTimeout(async () => {
      setSlow(true);
      // A page that compiles takes long too. Pulse's own script on that address does not.
      if (opened.origin !== "null" && !await reachesPreviews(opened.origin) && !isOver) setProblem(outOfReach(opened.origin));
    }, SLOW_MS);
    return () => {
      isOver = true;
      window.clearTimeout(timer);
    };
  }, [silent, opened]);

  // ── Comparing ─────────────────────────────────────────────────────────────

  const [compared, setCompared] = useState<{ views: ComparedView[]; time: number; open: boolean } | null>(null);
  const [comparing, setComparing] = useState(false);
  const compare = async () => {
    if (!comments.compare) return;
    setComparing(true);
    const views = await comments.compare();
    setComparing(false);
    if (views.length) setCompared((last) => ({ views, time: (last?.time ?? 0) + 1, open: true }));
  };
  // omp is done with what was sent: this is the moment to look.
  const [fresh, setFresh] = useState(false);
  const wasRunning = useRef(running);
  const comparable = comments.compare !== null;
  useEffect(() => {
    if (wasRunning.current && !running && comparable) {
      haptic("success");
      setFresh(true);
    }
    wasRunning.current = running;
  }, [running, comparable]);

  useLayoutEffect(() => {
    leave.current = active ? comments.leave : null;
    return () => { leave.current = null; };
  });

  // ── Room ──────────────────────────────────────────────────────────────────

  const room = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size | null>(null);
  const [lift, setLift] = useState(0);
  const { target } = comments;
  const scale = wide && size ? size.width / DESKTOP_WIDTH : 1;
  const isWriting = target !== null;
  useLayoutEffect(() => {
    // The keyboard takes room from the words, not from the page: laid out anew,
    // what was tapped would be somewhere else.
    if (isWriting || !room.current) return;
    const observer = new ResizeObserver(([entry]) => setSize(entry!.contentRect));
    observer.observe(room.current);
    return () => observer.disconnect();
  }, [isWriting]);
  const about = target?.place.of;
  useLayoutEffect(() => {
    if (!about || !panel.current || !room.current) return setLift(0);
    const measure = () => {
      if (panel.current && room.current) setLift(liftFor(about, scale, panel.current.getBoundingClientRect().top - room.current.getBoundingClientRect().top));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(panel.current);
    observer.observe(room.current);
    return () => observer.disconnect();
  }, [about, scale]);

  const [menus, setMenus] = useState(0);
  const servers = usePreviewServers(session, menus).filter((server) => link.kind === "file" || server.port !== link.port);
  const openOutside = async () => {
    const { url } = await addressOf(path);
    window.open(url, "_blank", "noopener,noreferrer");
  };

  return (
    <>
      <div ref={room} className="relative mt-[env(safe-area-inset-top)] min-h-0 flex-1 overflow-hidden" data-testid="live-page" data-painted={painted || undefined}>
        {opened ? (
          <iframe
            key={opened.visit}
            ref={frame}
            src={opened.url}
            title={`Live preview of ${address.name}`}
            sandbox={opened.origin === "null" ? SANDBOX : `${SANDBOX} allow-same-origin`}
            allow="clipboard-write; fullscreen"
            referrerPolicy="no-referrer"
            data-testid="preview-iframe"
            onLoad={() => void arrived(opened)}
            className={cn("absolute top-0 left-0 origin-top-left border-0 bg-white transition-transform duration-200 motion-reduce:transition-none",
              active && !commentable && "pointer-events-none")}
            style={size ? { width: size.width / scale, height: size.height / scale, transform: `translateY(${-lift}px) scale(${scale})` } : { width: "100%", height: "100%" }}
          />
        ) : null}
        {/* Over the page until it has drawn something. The page itself must not be made invisible for that long:
            a browser does not count what nobody can see as drawn, so it would never say that it has.
            It lifts softly and comes back at once: a page that is opened again is white at first. */}
        <div className={cn("absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black text-white/70",
          painted && "pointer-events-none opacity-0 transition-opacity duration-200 motion-reduce:transition-none")}>
          {painted || problem ? null : (
            <>
              <Spinner size={24} label="Opening page" />
              {slow ? <p className="text-ui">Waiting for {address.name}</p> : null}
            </>
          )}
        </div>
        {problem ? (
          <div className="dark absolute inset-0 flex flex-col items-center justify-center bg-black" data-testid="preview-problem">
            {problem.waiting ? (
              <EmptyState icon={<Spinner size={24} label={null} />} title={`${address.name.split("/")[0]} isn’t running`} description="It opens as soon as it is back." />
            ) : (
              <EmptyState icon={<UnplugIcon />} title="Couldn’t open the preview" description={problem.text} action={{ label: "Try again", onClick: () => void open(path) }} />
            )}
            {problem.command ? (
              <div className="flex max-w-full items-center gap-1 px-4">
                <code className="min-w-0 rounded-lg bg-surface-1 px-3 py-2 font-mono text-code wrap-anywhere text-foreground">{problem.command}</code>
                <CopyButton text={problem.command} label="Copy command" />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* The bar keeps its room while words are written over it, so the page keeps its own. */}
      <div className="relative shrink-0">
        <StageBar edge="bottom" className={active ? "invisible" : undefined}>
          <StageAction Icon={XIcon} label="Close preview" data-testid="preview-close" onClick={onClose} />
          <DropdownMenu onOpenChange={(next) => { if (next) setMenus((count) => count + 1); }}>
            <DropdownMenuTrigger
              render={
                <button type="button" aria-label={`${address.name}. Page options`} data-testid="preview-address-pill" className={cn(STAGE_ACTION, "min-w-0 shrink px-3")}>
                  {running ? <Spinner size={14} label="omp is working" /> : null}
                  <span className="min-w-0 truncate text-note text-white/80">{address.name}</span>
                  <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-white/60" />
                </button>
              }
            />
            <DropdownMenuContent side="top" align="center" sideOffset={8} data-testid="preview-menu">
              <DropdownMenuChoice icon={<RefreshCwIcon />} title="Reload" data-testid="preview-reload" onClick={() => void open(path)} />
              <DropdownMenuCheckboxItem checked={wide} onCheckedChange={setWide} data-testid="preview-wide"><MonitorIcon aria-hidden strokeWidth={1.75} />Desktop width</DropdownMenuCheckboxItem>
              <DropdownMenuChoice icon={<ExternalLinkIcon />} title="Open in browser" data-testid="preview-outside" onClick={() => void openOutside().catch((error: unknown) => setProblem({ text: humanizeDaemonError(error) }))} />
              {servers.length ? <DropdownMenuSeparator /> : null}
              {servers.map(({ port, title }) => (
                <DropdownMenuChoice key={port} icon={<AppWindowIcon />} title={title ?? `localhost:${port}`} subtitle={title ? `localhost:${port}` : undefined} data-testid="preview-other"
                  onClick={() => onLink({ kind: "port", port, path: "/", label: `localhost:${port}` })} />
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="flex">
            {comparable ? (
              <StageAction Icon={SquareSplitHorizontalIcon} label={fresh ? "Compare with before, omp is done" : "Compare with before"} data-testid="preview-compare" aria-busy={comparing} disabled={comparing || !painted || problem !== null}
                onClick={() => { setFresh(false); void compare(); }}>
                {comparing ? <Spinner size={14} label={null} /> : fresh ? <span aria-hidden className="size-2 rounded-full bg-dot-success" /> : null}
              </StageAction>
            ) : null}
            {comments.start ? (
              <StageAction Icon={MessageSquarePlusIcon} label={comments.count ? `Comment on this page, ${comments.count} so far` : "Comment on this page"} data-testid="page-comment" disabled={!painted || problem !== null}
                onClick={() => { setFresh(false); comments.start?.(); }}>
                {comments.count || null}
              </StageAction>
            ) : null}
          </div>
        </StageBar>
        {active && host ? (
          <div ref={panel} className="absolute inset-x-0 bottom-0">
            <CommentPanel
              host={host}
              target={target}
              busy={comments.busy}
              count={comments.count}
              hint={commentable ? "Tap what should change" : null}
              about={about ? (
                <div className="flex items-center gap-2 pb-2">
                  <p className="min-w-0 flex-1 truncate text-note" data-testid="comment-element">
                    {about.element.label}
                    {about.element.component ? <span className="text-tertiary"> · {about.element.component}</span> : null}
                  </p>
                  {target.wider ? <IconAction Icon={ExpandIcon} label="Choose what is around it" data-testid="comment-widen"
                    // The keyboard stays, and with it the room.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => channel?.say({ pulse: "widen" })} /> : null}
                </div>
              ) : null}
              onSave={comments.save}
              onTarget={comments.clear}
              onDone={comments.leave}
              onSent={comments.sent}
            />
          </div>
        ) : null}
      </div>

      {compared ? <ComparedViews key={compared.time} views={compared.views} open={compared.open} onOpenChange={(next) => setCompared({ ...compared, open: next })} /> : null}
    </>
  );
}
