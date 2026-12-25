// What must be true of every painted frame, in plain words, and the check for each.
// The judge sees only what was painted, what the finger did and who wrote the
// position. It knows nothing about how the viewport decides.
//
// Where a check allows something, it is something a person does not notice, and the
// allowance says why.

export const RULES = {
  still: "While the reader is away from the end, the text they are reading moves only with their finger or its momentum.",
  finger: "With a finger on the transcript, nothing moves it but that finger.",
  asked: "What the reader asked to see (a fold they tapped, a row they jumped to, the message they sent) comes into place in one movement and stays until they touch the chat.",
  tap: "A tap acts on what was under the finger, or right beside it.",
  end: "While following, text is in sight within a quarter of a second of being written, the view ends at the very end, and it never goes back: what gets shorter as an agent works leaves its room to what comes next.",
  on: "Only the reader reaching the end, a tap on Down or their own send turns following on.",
  off: "Only the reader leaving the end, a fold they tap, a jump or a send turns following off; and leaving always works.",
  open: "A chat appears already in its place, the end or where the reader left it, and does not move by itself after that.",
  fill: "A chat with older rows to come has enough of them above its newest message for a swipe, before anybody has touched it.",
  once: "The position has one owner: no write takes back another before the frame is painted.",
  resize: "The keyboard moves the text with it and puts it back; turning the phone keeps the text being read on screen.",
  latest: "A tap on Down arrives at the end within a second and stays there.",
  blank: "There is always text on the screen.",
  seen: "What the app records about the text its reader saw move (`scroll.seen`) is what was painted. On a phone it is all there is to go by.",
};

/** One frame's rounding. The browser draws a block on whole pixels, so its place can differ by one with nothing having moved. */
const STILL_PX = 1;
/** That rounding goes both ways. Always the same way it is a drift, which is seen, so it may not add up either. */
const CREEP_PX = 2;
/** A page that is hidden or busy paints nothing, and nothing on it can move. Only this much of such a gap counts as time. */
const FREEZE_MS = 50;
/**
 * How long a piece of text may take to come into sight: it slides in from below the composer instead of making the page jump
 * by its height. Looking at something new takes the eye about as long.
 */
const SIGHT_MS = 250;
/** From then on only the padding under the newest text is still moving into view. There is nothing in it to see. */
const ARRIVE_MS = 600;
/** How long something the reader asked for may be on its way. They are watching it go. */
const TRAVEL_MS = 1200;
/** That long without moving ends a movement. */
const PAUSE_MS = 100;
/**
 * A reader who stops within a line of the end is following, and stays exactly where they stopped until something arrives:
 * closing the last few pixels by itself would be the view moving on its own.
 */
const AT_END_PX = 24;
/** As much above the end as a swipe needs (LoadEarlier's FILL_PX). */
const SWIPE_PX = 120;
/** Where a jump puts its row (message-navigation.ts), and a send its message (the transcript's top padding). */
const RESTS_AT = { row: 12, sent: 72, arrow: 104 };
/** A turned phone wraps every line anew. The paragraph being read may be up to three lines from where the eyes were. */
const TURNED_PX = 80;
/** Two lines. Turned on its side with the keyboard open, a phone has less than that between the header and the composer. */
const ROOM_PX = 56;
/**
 * The end of a chat is the padding under its newest text, and lies behind the composer. When what was there shrank under a
 * resting finger, the last few pixels of blank room close one at a time, and the momentum of a fling into them holds that up.
 */
const UNDER_PX = 4;
/** The inside of a fold slides this far while it opens, by design (styles.css, .fluid-collapse-inner). */
const SLIDE_PX = 4;
/**
 * How far a page can be from the finger that dragged it: the 15 px a phone waits to be sure it is a drag, and one frame in
 * which the finger's part was not to be told from the browser's.
 */
const DRAG_PX = 64;

/**
 * The reading line: two fifths of the way down the transcript, which is the middle
 * of the text between the floating header and the composer. When something on
 * screen changes size, either what is above it or what is below it has to move;
 * the line says which half the reader is in.
 */
export const readingLine = (frame) => frame.ch * 0.4;

/** The block at `line`, or the nearest below it, or the last one above. A picture that has not loaded has no height, and nobody reads it. */
function blockAt(blocks, line) {
  let above = null;
  for (const block of blocks) {
    if (block[2] <= 0) continue;
    if (block[1] + block[2] > line) return block;
    above = block;
  }
  return above;
}
const byId = (blocks, id) => blocks.find((b) => b[0] === id);
const inSight = (block, frame) => block[1] < frame.ch && block[1] + block[2] > 0;

/**
 * The block the reader is on in `a` that is still there in `b`; if it went, its nearest surviving neighbour. The inside of a
 * fold that was drawn afresh, and has yet to open again, is there with no height: it went.
 */
function readingBlock(a, b) {
  const first = blockAt(a.blocks, readingLine(a));
  if (!first) return null;
  const there = ([id]) => byId(b.blocks, id)?.[2] > 0;
  if (there(first)) return first;
  const near = a.blocks.filter((x) => there(x) && inSight(x, a));
  near.sort((x, y) => Math.abs(x[1] - first[1]) - Math.abs(y[1] - first[1]));
  return near[0] ?? null;
}

/**
 * The line can run between two paragraphs, with the one above at least as near to it as `below`, the one that counts as being
 * read. A picture that loads between them has to push one of the two away, and it is as good if that is the lower one.
 */
function blockBefore(frame, below) {
  const line = readingLine(frame);
  if (below[1] <= line) return null;
  const above = frame.blocks.findLast((x) => x[2] > 0 && x[1] + x[2] <= line);
  return above && line - (above[1] + above[2]) <= below[1] - line ? above : null;
}

/**
 * @param frames painted frames in order, as page.jsx records them
 * @returns {{ rule: string, t: number, px: number, text: string, notes: string[] }[]} broken rules, first occurrence of each stretch
 */
export function judge(frames) {
  const broken = [];
  const report = (rule, frame, px, text, index) => {
    const notes = frames.slice(Math.max(0, index - 3), index + 1).flatMap((f) => f.notes.map((n) => `${Math.round(f.t)} ms: ${n}`));
    broken.push({ rule, t: frame.t, px: Math.round(px * 10) / 10, text, notes, index });
  };

  /** Time in which something could be seen. All the times below are on this clock. */
  let now = 0;
  let creep = 0;
  let grewAt = -1e9;
  let behind = -1e9; // since when a following view has not been at the end
  let rested = false; // following since the reader stopped near the end, with nothing new since
  let vacant = 0; // the blank room under the end when a reader stopped there: under the message they had sent, for its reply
  let appeared = -1e9; // when the chat was first seen in this visit
  let arrivedOnce = false;
  let landed = null; // what the finger came down on
  let asked = null; // what the reader asked to see, until they touch the chat again
  let latest = null;
  let gesture = null; // the current or last touch: what it scrolled
  let lastMove = -1e9; // when the reader last moved the view towards the end
  let followed = -1e9; // when following last turned on
  let streamed = -1e9; // when a reply was last being written
  let written = []; // where the text ended in recent frames, to see how long each piece takes to come into sight
  let left = null; // what the reader was looking at when they left the chat
  let again = false; // this visit began on top of the last one, for the newest message
  let dragged = 0; // what a finger scrolled in a chat that is not on the screen yet
  let untouched = true; // nobody has touched the chat on this visit
  let filled = 0; // when there last was enough of it for a swipe, or more on its way

  // Another app in front ends a touch. The finger of the replay knows nothing of that and stays down.
  let cut = false;
  for (const frame of frames) {
    cut = frame.finger && (cut || frame.notes.some((note) => note.startsWith("another app")));
    if (cut) frame.finger = false;
  }

  for (let i = 0; i < frames.length; i++) {
    const c = frames[i];
    const p = frames[i - 1];
    if (p) now += Math.min(c.t - p.t, FREEZE_MS);

    // Every rule below goes by how far the page is held to have gone with the finger. A phone ignores the first few pixels.
    // A drag that moved nothing at all was the scroll of something else, a code block say.
    if (c.drag?.[1] && c.shown && Math.abs(c.drag[0]) >= 60 && Math.abs(c.drag[0] + c.drag[1]) > DRAG_PX) {
      report("drag", c, c.drag[0] + c.drag[1], `the finger went ${c.drag[0]} px and the page ${-c.drag[1]} px with it`, i);
    }

    const touched = p && c.finger && !p.finger;
    if (touched) {
      gesture = { from: i, scrolled: 0, wasFollowing: p.follow, lifted: null };
      latest = null;
    }
    for (const note of c.notes) {
      const [, how, on] = /^the finger lands (on|beside) (.+)/.exec(note) ?? [];
      // On a chat that is still opening it ends what the view was on its way to, as on any other.
      if (on && on !== "the transcript" && !c.shown) asked = null;
      // Before the chat was shown there was nothing to aim at.
      if (on) landed = { how, on: p?.shown ? on.split(" or ").map((what) => what.replace("fold ", "")) : ["the text"], at: p };
      const [, toggled] = /^fold (\S+) toggles/.exec(note) ?? [];
      if (toggled && !landed.on.includes(toggled)) report("tap", c, 0, `the finger was ${landed.how} ${landed.on.join(" or ")} and fold ${toggled} moved`, i);
      const [, given] = /^the browser gives the tap to (?:no )?fold ?(\S*)/.exec(note) ?? [];
      if (given !== undefined && landed) {
        // The one the finger was on, wherever it is now. Beside one, the browser's choice, as long as that has not moved.
        const there = given && landed.on.includes(given) && Math.abs((byId(landed.at?.blocks ?? [], given)?.[1] ?? NaN) - (byId(p?.blocks ?? [], given)?.[1] ?? NaN)) <= 1;
        const meant = landed.how === "on" && landed.on[0] !== "the text" ? landed.on[0] : there ? given : null;
        if (meant && byId(p?.blocks ?? [], meant) && !c.notes.includes(`fold ${meant} toggles`)) report("tap", c, 0, `the finger was ${landed.how} fold ${meant}, and the tap did nothing`, i);
      }
      const [, kind, id] = /^(?:(?:the reader (sends) a message)|(?:(jump) to row \S+)) (\S+)/.exec(note)?.filter((x, n) => n === 0 || x) ?? [];
      if (toggled || id) asked = { kind: toggled ? "fold" : kind === "sends" ? "sent" : "row", id: toggled ?? id, at: now };
      if (toggled || id) latest = null;
      // Asked for while the chat was still opening: that is what it opens at, not where they had left it.
      if ((toggled || id) && !c.shown) left = null;
      if (note === "Down is pressed") latest = { at: now, wait: 1000 };
      if (note.startsWith("window reseeded") && latest) latest.wait += now - latest.at;
    }

    if (!p) continue;
    // ---- A visit begins ------------------------------------------------------
    if (c.visit !== p.visit) {
      const last = frames.slice(0, i).findLast((f) => f.shown && f.visit === p.visit);
      // What they had asked for, if they had not touched the chat since: that is what stays where it is.
      left = last && !last.follow && last.end - last.ch > 2 ? { frame: last, block: (asked && byId(last.blocks, asked.id)) || readingBlock(last, last) } : null;
      // They asked for the newest message.
      again = c.notes.some((note) => note === "the chat is opened on top of itself");
      if (again) left = null;
      creep = dragged = 0;
      written = [];
      asked = latest = gesture = null;
      arrivedOnce = false;
      untouched = true;
      filled = now;
    }
    if (c.finger) untouched = false;
    if (!arrivedOnce) dragged += c.reader;
    // The keyboard was up for some of the opening: the place was found for that screen, and a finger may hold it there.
    if (!arrivedOnce && left && c.visit !== left.frame.visit && c.ch !== left.frame.ch) left.other = true;
    const room = c.ch - c.composer >= ROOM_PX;
    // Behind its curtain too: that waits for the screen to be full, and lifts without it when it has waited long enough.
    if (!untouched || left || !c.follow || !c.rows || !c.more || c.sh > c.ch + SWIPE_PX) filled = now;
    else if (now - filled > SIGHT_MS) {
      report("fill", c, c.sh - c.ch, `${Math.round(now - filled)} ms with ${c.sh - c.ch} px to scroll, and nobody is reading the older rows`, i);
      filled = now;
    }
    if (!c.shown) continue;
    if (!c.blocks.length) {
      // Shown before anything has arrived: a slow computer, not a view that went somewhere empty.
      if (c.rows === 0) continue;
      if (room && p.shown && !c.drawn) report("blank", c, 0, "there is no text on the screen", i);
      continue;
    }
    if (!arrivedOnce) {
      arrivedOnce = true;
      appeared = now;
      if (left) {
        const { frame, block } = left;
        const back = block && byId(c.blocks, block[0]);
        // `after` is what the finger scrolled between the last frame of that visit and its end.
        const from = block && block[1] - (frame.after ?? 0) - dragged;
        const off = back ? back[1] - from : Infinity;
        // Another size of screen, or so much less of the block that none of it would show: then it is enough that it is there.
        const exact = frame.ch === c.ch && !left.other && frame.cw === c.cw && !(back && from + back[2] <= 0);
        if (block && !(back && (exact ? Math.abs(off) <= STILL_PX + 0.5 + (block[0].includes("/") ? SLIDE_PX : 0) : inSight(back, c)))) {
          report("open", c, off, back ? `the reader left with ${block[0]} at ${block[1]} px and came back to it at ${back[1]} px${dragged ? `, ${Math.round(-dragged)} of it their finger's` : ""}` : `the reader left at ${block[0]} and it is not on the screen they came back to`, i);
        }
      } else if (again && !c.follow) {
        report("open", c, c.end - c.ch, `the chat was opened for its newest message and appeared ${Math.round(c.end - c.ch)} px short of its end`, i);
      } else if (c.follow && (c.streaming ? room && c.last > c.ch - c.composer + STILL_PX : c.end - c.ch > STILL_PX)) {
        report("open", c, c.end - c.ch, `the chat appeared ${Math.round(c.end - c.ch)} px short of its end`, i);
      }
    }
    if (!p.shown) continue;

    for (const { px, gone } of c.seen) {
      // Where text is painted is known in the next frame, that there is none left in the same one.
      const [was, now] = gone ? [p, c] : [frames[i - 2], p];
      const moved = was?.visit === now.visit ? was.blocks.flatMap(([id, top]) => { const is = byId(now.blocks, id); return is ? [is[1] - top + now.reader] : []; }) : [];
      if (gone ? moved.length : !moved.some((by) => Math.abs(by - px) <= STILL_PX + 1)) report("seen", c, px, `the app recorded ${gone ? "that everything on the screen had gone" : `text painted ${px} px out of place`}, and it was not`, i);
    }

    // ---- Who wrote -----------------------------------------------------------
    // Less than half a pixel is the browser rounding what it was given.
    const writes = c.writes.filter(([a, b]) => Math.abs(a - b) >= 0.5);
    // Two writes can be one owner's: to find out what a tap hit the browser lays the page out between frames, and what had
    // changed by then is put right there. Nobody sees the first of them.
    // The page is put right before it is asked what a finger has come down on, which is one more.
    if (writes.length > (c.notes.some((note) => note.startsWith("the finger lands")) ? 2 : 1) && Math.abs(writes.reduce((sum, [a, b]) => sum + b - a, 0)) <= STILL_PX) report("once", c, writes.length, `${writes.length} writes in one frame: ${writes.map(([a, b]) => `${a} > ${b}`).join(", ")}`, i);

    // ---- The touch -----------------------------------------------------------
    if (gesture) gesture.scrolled += c.reader;
    if (gesture && p.finger && !c.finger) gesture.lifted = now;
    if (c.reader > 0) lastMove = now;
    if (asked && Math.abs(c.reader) >= STILL_PX) asked = null;

    const width = c.cw - p.cw;
    const height = c.ch - p.ch;
    const lag = c.end - c.ch;
    // What was added or taken away at the end. Rows dropped at the top make the chat shorter without either.
    const mark = readingBlock(p, c);
    const marked = mark && byId(c.blocks, mark[0]);
    const change = marked ? c.end - marked[1] - (p.end - mark[1]) : c.end + c.top - p.end - p.top;
    if (change > 0.5) grewAt = now;
    if (c.streaming) streamed = now;
    if (c.follow && !p.follow) rested = now - lastMove < 150 || c.reader > 0;
    if (!c.follow || height || width || Math.abs(change) > 0.5) rested = false;
    // Their own doing. It is filled and never closed, and a keyboard only covers some of it for a while.
    vacant = !c.follow ? 0 : p.follow ? Math.max(0, vacant + (vacant ? height : 0)) : rested ? Math.max(0, -lag) : 0;
    // A thought that folds while the agent works leaves its room to the next one, until that has filled it.
    if (c.follow && p.follow && p.streaming) vacant = Math.max(vacant, -lag);
    const recent = frames.slice(frames.findLastIndex((f) => c.t - f.t > PAUSE_MS) + 1, i + 1);

    // ---- Following on and off ------------------------------------------------
    const rejoined = c.follow && !p.follow && !latest && asked?.kind !== "sent";
    if (c.follow && !p.follow) {
      followed = now;
      const reader = now - lastMove < 150 || recent.some((f) => f.reader > 0);
      if (rejoined && !reader) report("on", c, lag, `following turned itself on ${Math.round(p.end - p.ch)} px from the end`, i);
      if (rejoined && reader && Math.min(lag, p.end - p.ch) > AT_END_PX + STILL_PX) report("on", c, lag, `following turned on ${Math.round(lag)} px from the end`, i);
      asked = null;
    }
    const landing = c.notes.some((note) => note.startsWith("the finger lands"));
    if (!c.follow && p.follow && !(c.finger || p.finger || landing || recent.some((f) => f.reader < 0) || asked || latest)) report("off", c, lag, "following stopped by itself", i);
    // Lifted after really scrolling away: the view is theirs.
    if (gesture?.lifted && now - gesture.lifted > 120 && !gesture.judged) {
      gesture.judged = true;
      if (gesture.wasFollowing && c.follow && gesture.scrolled < -40 && !latest && lag < -gesture.scrolled - 30) {
        if (!frames.slice(gesture.from, i + 1).some((f) => f.reader > 0)) report("off", c, gesture.scrolled, `the reader scrolled ${Math.round(-gesture.scrolled)} px up and was taken back to the end`, i);
      }
    }

    // ---- Down ----------------------------------------------------------------
    if (latest && now - latest.at > latest.wait) {
      if (!(c.follow && (lag <= AT_END_PX || now - grewAt < ARRIVE_MS))) report("latest", c, lag, `a second after tapping Down the end is ${Math.round(lag)} px away`, i);
      latest = null;
    }

    // ---- Turning the phone ---------------------------------------------------
    if (width !== 0) {
      creep = 0;
      // A message sent in the very same frame was not there to be looked at yet. A finger that comes down in it stops what was
      // on its way to them, and what they saw go by has to stay in sight.
      // A fling goes on meanwhile, and what it scrolled cannot be told from what the new shape took away.
      const coasting = p.reader !== 0;
      const reading = !p.follow && !latest && !coasting && (asked && !touched ? byId(p.blocks, asked.id) : readingBlock(p, p));
      if (reading) {
        const turned = byId(c.blocks, reading[0]);
        const line = readingLine(c);
        // Text that was not at the line, for want of any there, is as far from it as part of the screen.
        const gap = ([, top, height], at) => Math.max(0, top - at, at - top - height);
        const near = turned && (asked ? inSight(turned, c) : gap(turned, line) <= (gap(reading, readingLine(p)) * c.ch) / p.ch + TURNED_PX);
        // At the very top there is nothing above to bring the text down with.
        if (!near && c.top > 1) report("resize", c, turned ? turned[1] - line : Infinity, `the reader was on ${reading[0]}; after turning the phone it is ${turned ? `at ${turned[1]} px, the reading line at ${Math.round(line)}` : "off the screen"}`, i);
      }
      if (touched) asked = null;
      if (asked) asked.moved = now;
      written = [];
      continue;
    }

    const held = c.finger && p.finger;
    if (held || !c.follow || rejoined) {
      const target = asked && byId(p.blocks, asked.id) && byId(c.blocks, asked.id) ? byId(p.blocks, asked.id) : null;
      let reading = target ?? readingBlock(p, c);
      if (!reading) { creep = 0; continue; }
      let block = byId(c.blocks, reading[0]);
      // The keyboard moves the text with it, unless a finger is holding the text, or it was placed at the top of the screen.
      // Blank room under the text goes first, and the text stays where it is.
      const blank = Math.max(0, p.ch - p.end + c.reader);
      const moves = height < 0 ? Math.min(0, height + blank) : blank > STILL_PX ? 0 : height;
      const lift = !held && (!target || asked.kind === "fold") ? moves : 0;
      // Whoever opens the keyboard has turned from the fold to the message box, and the title can go off the top with the rest.
      if (asked && lift < 0) asked.left = true;
      let error = block[1] - reading[1] + c.reader - lift;
      const above = !target && Math.abs(error) > STILL_PX && blockBefore(p, reading);
      const stayed = above && byId(c.blocks, above[0]);
      if (stayed && Math.abs(stayed[1] - above[1] + c.reader - lift) < Math.abs(error)) {
        [reading, block] = [above, stayed];
        error = block[1] - reading[1] + c.reader - lift;
      }
      // A finger landing or lifting in the very frame the keyboard moves in: either one can have come first.
      if (height && c.finger !== p.finger && Math.abs(error + lift) < Math.abs(error)) error += lift;
      // Nor a message that a tap on one of the arrows has placed near the top of the screen.
      if (height && Math.abs(error + lift) <= STILL_PX && p.blocks.some((x) => Math.abs(x[1] - RESTS_AT.arrow) <= 2)) error = 0;

      // ---- What was asked for, on its way --------------------------------------
      if (asked && !asked.arrived) {
        // Not under a finger that was there already.
        if (held) asked.at = asked.moved = now;
        asked.moved ??= asked.at;
        if (target && Math.abs(error) > STILL_PX) {
          asked.moved = now;
          if (asked.kind === "fold" && error > 0) report("asked", c, error, `the title of the fold the reader tapped dropped ${Math.round(error)} px`, i);
          if (asked.way && Math.sign(error) !== asked.way) report("asked", c, error, `${asked.id} was on its way ${asked.way < 0 ? "up" : "down"} and moved ${Math.round(error)} px back`, i);
          asked.way = Math.sign(error);
        } else if (!target && writes.length) {
          asked.moved = now; // still too far away to be in the sample
        }
        // A row near either end of the chat rests where the end lets it, whatever is loaded below it once it is there.
        if (lag <= STILL_PX || c.top <= 1) asked.edge = true;
        else if (asked.moved === now) asked.edge = false;
        if (now - asked.moved >= PAUSE_MS || now - asked.at >= TRAVEL_MS) {
          asked.arrived = true;
          const rests = RESTS_AT[asked.kind];
          if (!target && room) report("asked", c, Infinity, `${asked.id} is not on the screen`, i);
          else if (!target) continue;
          else if (rests !== undefined && !asked.edge && Math.abs(block[1] - rests) > 2) report("asked", c, block[1] - rests, `${asked.id} ended at ${block[1]} px instead of ${rests}`, i);
          else if (rests === undefined && !asked.left && (block[1] < 0 || block[1] + block[2] > c.ch)) report("asked", c, block[1], `the title of the fold the reader tapped is at ${block[1]} px, off the screen`, i);
        }
        creep = 0;
      } else if (error < 0 && c.top <= 1) {
        creep = 0; // at the very top, with nothing above to make up for it with
      } else if (block[2] < reading[2] - STILL_PX && reading[1] + reading[2] > 0 && reading[1] + Math.min(0, lift) + block[2] <= 0) {
        // What was read shrank to above the screen: where it started is no use to anyone, its end is what is left of it.
        if (!inSight(block, c)) report(held ? "finger" : "still", c, error, `${reading[0]} got ${Math.round(reading[2] - block[2])} px shorter and is off the screen`, i);
        creep = 0;
      } else if (reading[0].includes("/") && Math.abs(error) <= SLIDE_PX) {
        creep = 0;
      } else {
        const rule = held ? "finger" : height ? "resize" : target ? "asked" : "still";
        creep += error;
        if (Math.abs(error) > STILL_PX) {
          report(rule, c, error, height && !held ? `the screen changed by ${height} px and ${reading[0]} moved ${Math.round(block[1] - reading[1])} px` : `${reading[0]} moved ${Math.round((block[1] - reading[1]) * 10) / 10} px${c.reader ? `, ${Math.round(-c.reader)} of it the reader's` : ""}`, i);
          creep = 0;
        } else if (Math.abs(creep) > CREEP_PX) {
          report(rule, c, creep, `${reading[0]} crept ${Math.round(creep * 10) / 10} px over several frames`, i);
          creep = 0;
        }
      }
      // Until the finger came down, what they had asked for was what they were looking at.
      if (touched) asked = null;
      continue;
    }
    creep = 0;

    // ---- Following -----------------------------------------------------------
    if (!(c.follow && p.follow) || c.finger || p.finger || c.sh <= c.ch + 1) { written = []; continue; }
    const lifted = Math.max(gesture?.lifted ?? -1e9, followed);
    const settled = now - Math.max(grewAt, lifted);
    const reading = readingBlock(p, c);
    const block = reading && byId(c.blocks, reading[0]);
    if (rested && lag <= AT_END_PX + STILL_PX) continue;
    if (p.end - p.ch < 0.5) behind = now;

    // Each piece of text by itself. At the speed some replies come in, the very newest is always a moment away.
    const shift = block ? block[1] + c.top - reading[1] - p.top : 0;
    // What was in sight goes out of it under a composer that grows, or a picture that loads above. It comes back as new text does.
    if (c.composer > p.composer || shift > STILL_PX) written = [];
    for (const w of written) w.end += shift;
    written.push({ at: now, end: c.last + c.top });
    while (written.length > 1 && now - written[1].at >= SIGHT_MS) written.shift();
    const [old] = written;
    const under = Math.min(old.end, c.last + c.top) - c.top - (c.ch - c.composer);
    if (room && !latest && now - old.at >= SIGHT_MS && under > STILL_PX) {
      report("end", c, under, `text written ${Math.round(now - old.at)} ms ago is still ${Math.round(under)} px under the composer`, i);
      written = [];
    }

    const went = block ? block[1] - reading[1] - Math.max(0, height) : 0;
    // Down is where the text goes when something under it went away, or to close blank room that was there.
    if (went > STILL_PX && p.end - p.ch >= -STILL_PX && !latest) {
      const gone = p.end - reading[1] - (c.end - block[1]);
      // Something came between the two paragraphs at the line, or the one that was there went behind the line of older steps:
      // it is as good if the other one of them stays.
      const other = [blockBefore(p, reading), p.blocks.find((x) => x[1] > reading[1] && byId(c.blocks, x[0])?.[2] > 0)];
      const stays = other.some((x) => x && x[1] < p.ch && byId(c.blocks, x[0])?.[1] - x[1] <= STILL_PX);
      if (went > (c.streaming && p.streaming && p.top >= 2 && now - appeared > ARRIVE_MS ? 0 : gone) + STILL_PX && !stays) report("end", c, went, `${reading[0]} went ${Math.round(went)} px back down`, i);
    }

    if (lag > STILL_PX && settled > ARRIVE_MS) { report("end", c, lag, `${Math.round(settled)} ms after the last growth the end is still ${Math.round(lag)} px away`, i); grewAt = now; }
    // What arrives while the view is still on its way there makes the same journey longer.
    else if (lag > STILL_PX && !c.streaming && !p.streaming && !latest && now - Math.max(lifted, streamed, behind > Math.max(lifted, streamed) ? -1e9 : grewAt) > ARRIVE_MS) report("end", c, lag, `nothing is streaming and the end is ${Math.round(lag)} px away`, i);
    else if (lag < -vacant - UNDER_PX && p.end - p.ch < -vacant - UNDER_PX && c.top >= 2 && now - lifted > ARRIVE_MS) report("end", c, lag, `${Math.round(-lag)} px of nothing below the end`, i);
  }
  return broken;
}

/** One line per broken rule, for the log. */
export const explain = (b) => `${RULES[b.rule]}\n      at ${Math.round(b.t)} ms: ${b.text}${b.notes.length ? `\n      just before: ${b.notes.join("; ")}` : ""}`;
