# Reviewing what an agent builds

Look at a page while your agent works on it, tap what should change, and compare
it with how it was. The same works for pictures, documents and 3D parts.

## Open the page your agent is working on

When a dev server runs for a chat, such as `npm run dev`, a button with the page's
name appears under the chat's header. Tap it. The page opens and works as it does
on your computer: its links, forms, sign-in, and changes that appear as the agent
saves them. You don't forward a port and you don't change the project.

Links to `localhost` and to HTML files in a reply open the same way. **⋮ → Chat
settings → Live preview** lists the dev servers of the chat. Type the port of any
other one on your computer there.

Tap the name under the page to reload it, see it at desktop width, open it in your
browser or go to another server.

Over Tailscale and on your home network this needs no setup, or one command that
Pulse shows you. Behind another tunnel or proxy it needs a second address:
[Live previews](networking.md#live-previews).

## Say what should change

1. Tap the comment button beside the name.
2. Tap what you mean. To mean an area, hold your finger still, then drag around it.
3. Write what should change. **Add** keeps it and lets you comment on more; the
   arrow sends your comments to the chat. A message that you had begun there stays.

You can scroll in between. The button beside the element's name chooses what is
around it instead. Tap a pin to change its words or remove it.

Your agent gets the element and where it is in the code, the page's address, its
size and place on your screen, and a picture with your mark. Comments wait above
the message box until you send them, and are still there tomorrow.

Pictures, PDF pages, spreadsheets and documents take comments too: see
[Files it makes](getting-started.md#files-it-makes).

## Compare before and after

When your agent has changed a page that you commented on, the compare button under
the page shows both. Drag the line across. Pinch to look closer, and hold
one side to see the other in its place.

It works for two pictures in a reply as well, when their names say that they belong
together, such as `hero-before.png` and `hero-after.png`. Open one and tap the
compare button.

## Look at a 3D part

An STL file opens as a model. Turn it with one finger, zoom and move it with two.
Tap a point to read its place, and a second one for the distance between them. The
buttons turn it to its front, side and top, and show its edges. Comments work here
as well, and your agent gets the coordinates.

## What a preview cannot do

- **Sign in through another site** that returns to `localhost`, such as a Google
  sign-in that is set up for your computer. It would return to your phone. Sign-in
  that the project does itself works.
- **Use the camera, microphone or location.** Choose **Open in browser** for that.
- **Keep two projects' storage.** When you open another dev server, what the first
  one kept in the browser is cleared. Its cookies stay.
- **Show a picture from another site in a comment's picture**, if that site does not
  allow it. The Android app has no such gap: it photographs the screen.
