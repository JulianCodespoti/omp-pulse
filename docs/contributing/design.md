# Design

How every screen of the web client looks and speaks. The [Director](../../web/src/app/director)
screens set the standard; this page is what makes them so, for the next screen.
Colours, type and the icon are in the [brand guide](brand.md).

A screen is done when nothing on it can be taken away.

## Layout

- **Flat.** Content lies on the page. Lists are rows between hairlines. No card, border,
  fill or shadow around a group. A fill means an object of its own: a message bubble, a
  picture, a run of code, the thing you drag.
- **One list.** `Row` and `RowGroup` (`web/src/app/ui/Row.tsx`) are every list, on pages
  and in sheets. A setting is one line: its name on the left, its value on the right.
- **Space separates groups.** A group gets a title only when its neighbours would be
  confused with it.
- **One gutter.** Text starts 16px from the edge, on every screen and in every sheet.
- **Floating things are glass** (`glass-toast`, `glass-composer`): they stand over content,
  and only they have a shadow.

## Words

- **A label, not an explanation.** If a control needs a sentence, name it better.
- A sentence is right in three places: a consequence before something that cannot be
  undone, the way out after a failure, and what is shared or recorded.
- Say what happened and what to do, not how it works: "Couldn’t load the chats", **Retry**.
- One word for one thing: a **chat** (never a session or a conversation), a **computer**
  (never a host, a machine or a laptop), **omp** for the agent.
- Titles and labels have no full stop. British English, sentence case, no emoji.

## Type and colour

| | Class |
|---|---|
| What the reader came for | `text-ui`, `text-foreground` |
| What it is about: a value, a time, a folder | `text-meta` or `text-ui`, `text-tertiary` |
| A group's title | `text-meta font-medium text-muted-foreground` |
| Code and commands | `font-mono text-code` |

- Weight does not mark importance; place and colour do. Numbers are `tabular-nums`, not mono.
- **One accent**, on the one thing the reader most likely wants. Everything else is quiet.
- **An amber dot means it needs you.** Red is for a failure or a deletion. Success needs no
  colour: a grey tick, or nothing.

## Controls

- **One main button** on a screen, full width at the foot of a sheet. The X closes a sheet,
  so there is no Cancel beside it. `ConfirmSheet` asks, and keeps both answers.
- **An action everyone knows by its picture is an `IconAction`**: 32px to look at, 44px to
  hit, its words for a screen reader. Neighbours stand 12px apart (`gap-3`).
- **No chevron** on a row that opens a page. An arrow turns on a row that opens in place
  (`expanded`).
- **No icon that says the same on every row.** An icon earns its place by telling rows apart.
- **A field is text over a hairline** (`Input`, `Textarea`), with its name as the
  placeholder and the `aria-label`.
- Icons are Lucide at `strokeWidth={1.75}`.

## States

- **Empty**: `EmptyState`, an icon and two or three words. No advice.
- **Loading**: `SheetLoading` or `RowSkeleton`, still. Keep what is on screen while it refreshes.
- **Failed**: `Notice`, one line and one action, where the content would have been.

## Before you call it done

1. Photograph it with the [state camera](ui-review.md), beside a Director screen.
2. Take one thing away. If nobody would miss it, leave it out.
3. Read it at 150% text and in the light theme.
4. Every action reachable by touch has a name, and at least 44px.
