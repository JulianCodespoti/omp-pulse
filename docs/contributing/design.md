# Design

How every screen of the web client looks and speaks. The reference is **the ChatGPT app**:
when something here does not decide a question, open the same kind of screen there.
Colours, type and the icon are in the [brand guide](brand.md).

Two things make a screen good: the eye finds the thing before reading a word, and there are
few words to read. Icons, rounded groups and pills do the first. Take away sentences, never those.

## Surfaces

- The page is black. What can be used stands on something: a card, a pill or a circle, in `bg-card`.
  `bg-card` is one step above the page, and one step above a sheet inside a sheet, so nobody
  picks a grey by hand.
- **Settings, actions and facts are rows on a rounded card**: `Row` and `RowGroup`
  (`web/src/app/ui/Row.tsx`). A card of one row is a pill. Cards stand 24px apart.
- **A list that is the content itself is `plain`**: chats, projects, files, agents. Its rows lie on
  the page with no lines between them, and the open or pressed one is a rounded fill.
- **Floating things are glass** (`glass-pill`, `glass-toast`, `glass-composer`): they stand over content.
- No borders around things, no card inside a card.

## Icons

- **Every row in a settings card, a menu or an action sheet starts with an icon**, 22px, white,
  line. It is what people look for the second time they come.
- **A provider shows its logo** (`ProviderLogo`), an agent, a file or a skill the icon of its kind.
- An action everyone knows by its picture is an `IconAction` (32px to look at, 44px to hit).
  Any other action is a pill with its word, and an icon in front when there is a good one.
- The way out of a screen or a sheet is a round button: back on the left, X on the right.
- Lucide, `strokeWidth={1.75}`.

## Pills

- **Buttons are pills.** One `primary` on a screen; `size="lg"` where it stands at the foot of a page
  (a sheet's footer draws its buttons that big by itself). `size="sm"` beside content.
- **A kind, a state or a scope is a `Chip`** beside the name it belongs to: *scout*, *User*, *Off*.
  A plain value ("Medium", "$4.82") is text on the right of its row.
- **A choice between a few is `Segmented`**, a choice from a list is a `ChoiceRow` in a card or a
  `ChoiceChip` in a toolbar. The answers to a question are pills, one under the other.
- Fields are filled pills (`Input`), long ones rounded cards (`Textarea`), with their name above when
  the placeholder cannot say it.

## Words

- **A label, not an explanation.** If a control needs a sentence, name it better.
- A sentence is right in three places: a consequence before something that cannot be
  undone, the way out after a failure, and what is shared or recorded. It stands under the card
  (`footer`), small and grey.
- A subtitle carries a fact the title cannot: whose it is, where, since when.
- Say what happened and what to do, not how it works: "Couldn’t load the chats", **Retry**.
- One word for one thing: a **chat** (never a session or a conversation), a **computer**
  (never a host, a machine or a laptop), **omp** for the agent.
- Titles and labels have no full stop. British English, sentence case, no emoji.

## Type and colour

| | Class |
|---|---|
| A message, the text in a field | `text-body` (16/26) |
| A row, its value, a big button | `text-row` (16/22) |
| The title of a screen or sheet | `text-title font-semibold` (17/22), in the middle |
| A group's title | `text-ui font-medium text-muted-foreground` (14) |
| A subtitle, a line under a card | `text-note text-tertiary` (13) |
| A time or a count beside something | `text-meta text-tertiary` (12) |
| Code and commands | `font-mono text-code` |

- The drawer is where people start: its ways in are 20px and its chats 16px.
- The accent is for the one thing the reader most likely wants, for switches and for what is chosen.
- **An amber dot means it needs you.** Red is for a failure or a deletion.

## Arrows

- To the right (`chevron`): the row opens a page or a sheet.
- Up and down: the row opens a menu to choose from. `ChoiceRow` draws it.
- Turning (`expanded`): the row opens in place.
- None: the row does something at once.

## States

- **Empty**: `EmptyState`, an icon on a tile and two or three words, and a pill if there is a way on.
- **Loading**: `SheetLoading` or `RowSkeleton`, still. Keep what is on screen while it refreshes.
- **Failed**: `Notice`, one line and one action, where the content would have been.
- **Working**: one shimmering line that says what is being done. Nothing while a reply arrives: the words say it.
  What failed on the way is grey like the rest; red is for the turn that did not get there.

## Before you call it done

1. Photograph it with the [state camera](ui-review.md), beside the same kind of screen in ChatGPT.
2. Cover the words. Can you still tell the rows apart? If not, it lacks icons.
3. Read the words. Could one go? Then it goes.
4. Read it at 150% text and in the light theme.
5. Every action reachable by touch has a name, and at least 44px.
