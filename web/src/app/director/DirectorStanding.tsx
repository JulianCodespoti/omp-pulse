/**
 * How the chats of all computers stand, said by itself: who needs the reader, who is at work and what
 * finished since they last looked. It is read from the listing the app already has, so it is there as the
 * tab opens and costs no model.
 *
 * It is the last thing in the conversation, where that opens and where a thumb is, and has no place of its
 * own to keep: it scrolls away with the rest, and is gone once somebody starts to talk.
 */
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from "react";
import { CheckIcon } from "lucide-react";

import type { OmpSessionSummary } from "@/domain/protocol";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { getOmpLocal } from "@/platform/local-mode";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { useOpenElsewhere } from "../nav/open-elsewhere";
import { chatKey, compareWorking, missingNote, statusOn, useComputerNames, useOtherChats, useOtherComputers, type OtherComputer } from "../nav/other-chats";
import { openSwitcher } from "../nav/panels";
import { ScreenActivityContext } from "../nav/screen-activity";
import { useNow } from "../parts/duration";
import { activeTime, getLocalStateVersion, isUnsentChat, relativeTime, runningTime, sessionTitle, subscribeLocalState } from "../session-format";
import { sessionLine } from "../session-line";
import { STATUS_LABEL, type SessionState } from "../session-status";
import { useStoreValue } from "../store-hooks";
import { StatusDot, StatusRing } from "../ui/Status";
import { useDirector } from "./DirectorScope";
import { useDirectorDrafts } from "./knowledge";

/** More than this is a list to read, and the app has one. */
const ROWS = 5;
/** Often enough for "3m". */
const CLOCK_MS = 15_000;
const LOOKED_KEY = "director-looked";
/** For whoever has never looked: what finished longer ago is no news. */
const NEWS_MS = 24 * 60 * 60_000;

const TOLD = ["needs-you", "working", "unread"] as const satisfies readonly SessionState[];
type Told = (typeof TOLD)[number];

interface Standing {
  session: OmpSessionSummary;
  computer: OtherComputer | undefined;
  state: Told;
}

function lastLook(): number {
  const kept = Number(localStorage.getItem(LOOKED_KEY));
  return kept > 0 ? kept : Date.now() - NEWS_MS;
}

/** When the reader last looked at Director, before this time. */
function useLastLook(): number {
  const [since, setSince] = useState(lastLook);
  useEffect(() => {
    const leave = () => localStorage.setItem(LOOKED_KEY, String(Date.now()));
    const onVisibility = () => document.visibilityState === "hidden" ? leave() : setSince(lastLook());
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      leave();
    };
  }, []);
  return since;
}

function Glyph({ state }: { state: Told }): JSX.Element {
  return state === "working" ? <StatusRing /> : <StatusDot tone={state === "needs-you" ? "warning" : "unread"} size={8} />;
}

/**
 * `talking`: Director has been asked something, or is answering. `onShown` hears whether it is on screen,
 * for whatever says the same elsewhere.
 */
export function DirectorStanding({ controller, talking = false, onShown, className }: {
  controller: OmpSessionController;
  talking?: boolean;
  onShown: (shown: boolean) => void;
  className?: string;
}): JSX.Element | null {
  const director = useDirector();
  const active = useContext(ScreenActivityContext);
  const sessions = useStoreValue(controller.getStore(), (state) => state.sessions);
  const listed = useStoreValue(controller.getStore(), (state) => state.sessionsUpdatedAt !== null);

  // Gone for the rest of the visit once somebody talks: a list that came back under every reply would be in the way.
  const [left, setLeft] = useState(talking);
  if (talking && !left) setLeft(true);
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === "hidden") setLeft(false); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  const others = useOtherComputers(active && !left, true);
  const elsewhere = useOtherChats(others);
  const nameOf = useComputerNames(elsewhere);
  const { opening, openElsewhere } = useOpenElsewhere();
  const seen = useSyncExternalStore(subscribeLocalState, getLocalStateVersion, getLocalStateVersion);
  const since = useLastLook();
  const now = useNow(active, CLOCK_MS);
  const drafts = useDirectorDrafts(active).data?.drafts;
  const place = useRef<HTMLElement | null>(null);

  // The lines follow each message for as long as they are on screen, as the list's do.
  useEffect(() => active && !left ? controller.browseSessions?.() : undefined, [active, left, controller]);

  const standing = useMemo(() => {
    const all = [...sessions.map((session) => [session, undefined] as const), ...elsewhere];
    return all.flatMap(([session, computer]): Standing[] => {
      const state = statusOn(session, computer, undefined);
      const isTold = TOLD.some((told) => told === state) && !isUnsentChat(session) && (state !== "unread" || activeTime(session) > since);
      return isTold ? [{ session, computer, state: state as Told }] : [];
    }).sort((a, b) => TOLD.indexOf(a.state) - TOLD.indexOf(b.state) || (a.state === "working"
      ? compareWorking(a.session, b.session, elsewhere)
      : activeTime(b.session) - activeTime(a.session)));
    // `seen`: what has been read is kept outside React.
  }, [sessions, elsewhere, since, seen]);

  const note = missingNote(others);
  // A draft that can go is something to do, also when no chat asks for anything.
  const isQuiet = standing.length === 0 && drafts?.some((draft) => draft.open) === false;
  const isDrawn = !left && listed && (standing.length > 0 || isQuiet || note !== null);

  useEffect(() => {
    const element = place.current;
    if (!isDrawn || !element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => onShown(entries.at(-1)!.isIntersecting));
    observer.observe(element);
    return () => {
      observer.disconnect();
      onShown(false);
    };
  }, [isDrawn, onShown]);

  if (!isDrawn) return null;
  const rows = standing.length > ROWS ? standing.slice(0, ROWS - 1) : standing;
  const more = standing.length - rows.length;
  return (
    <section ref={place} data-testid="director-standing" aria-label="Your chats" aria-live="off" className={cn("flex min-w-0 flex-col", className)}>
      {rows.map(({ session, computer, state }) => {
        const key = chatKey(session, computer);
        const name = nameOf(computer);
        const title = sessionTitle(session);
        const line = opening === key ? { text: `Opening on ${computer?.name}…`, tone: "muted" as const, count: undefined } : sessionLine(session, state);
        const time = state === "working" && session.now ? runningTime(session.now.turnStartedAt, now) : relativeTime(activeTime(session), now);
        return (
          <button
            key={key}
            type="button"
            data-testid="director-standing-row"
            data-state={state}
            aria-label={[title, name ? `on ${name}` : null, STATUS_LABEL[state], line?.text].filter(Boolean).join(", ")}
            onPointerDown={computer ? () => getOmpLocal()?.expectChatOn?.(computer.url, session.path) : undefined}
            onClick={() => {
              haptic("light");
              if (computer) openElsewhere(session, computer);
              else director?.openChat(session.path);
            }}
            className="pressable -mx-2 flex min-h-12 min-w-0 items-center gap-3 rounded-lg px-2 py-1 text-left outline-none active:bg-foreground/[0.07] focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span aria-hidden className="grid w-3 shrink-0 place-items-center"><Glyph state={state} /></span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={cn("truncate text-row", state === "needs-you" ? "text-foreground" : "text-muted-foreground")}>{title}</span>
              {line ? (
                <span className={cn("flex min-w-0 text-note", line.tone === "warning" ? "text-warning" : line.tone === "danger" ? "text-danger" : "text-tertiary")}>
                  <span className="min-w-0 truncate">{line.text}</span>
                  {line.count ? <span className="shrink-0 whitespace-pre tabular-nums"> · {line.count}</span> : null}
                </span>
              ) : null}
            </span>
            {name ? <span className="max-w-[30%] shrink-0 truncate text-meta text-tertiary">{name}</span> : null}
            <span className="shrink-0 text-meta tabular-nums text-tertiary">{time}</span>
          </button>
        );
      })}
      {more > 0 ? (
        <button type="button" data-testid="director-standing-more" onClick={openSwitcher} className="-mx-2 flex min-h-11 items-center rounded-lg px-2 pl-8 text-left text-note text-tertiary outline-none active:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          {more} more
        </button>
      ) : null}
      {isQuiet || note ? (
        <p data-testid="director-standing-note" className="flex min-h-8 min-w-0 items-center gap-3 text-note text-tertiary">
          <span aria-hidden className="grid w-3 shrink-0 place-items-center">{isQuiet ? <CheckIcon className="size-3.5" strokeWidth={1.75} /> : null}</span>
          <span className="min-w-0 truncate">{[isQuiet ? "Nothing needs you" : null, note].filter(Boolean).join(" · ")}</span>
        </p>
      ) : null}
    </section>
  );
}
