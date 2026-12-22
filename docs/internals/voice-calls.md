# Voice calls

With an empty message box the send button becomes a call button. `/live` starts
a call too, in a chat or as the first thing in a new one. omp listens,
works in the same conversation and answers aloud. A bar takes the message
box's place; the draft waits behind it.

## Who does what

- **omp** runs the call (`live_connect` over RPC): the voice model, turn-taking,
  and handing requests to the coding agent. It uses the computer's Codex
  (ChatGPT) or Stencil sign-in and its own `live.*` settings.
- **The phone** owns the audio. `web/src/runtime/voice-call.ts` opens the
  microphone, makes a WebRTC offer and plays the answer. Audio goes straight
  between the phone and the voice service, never through the daemon.
- **The daemon** carries the offer and answer (`src/server/http/call.rs`) and
  decides when an unattended call is over (`src/omp/child/call.rs`).

## Ending a call

omp's own idle stop does not cover a call whose audio it does not carry, and
calls are billed by the minute. So the daemon hangs up when:

- the phone has not renewed for 45 seconds. It renews every 10;
- nobody has spoken for 3 minutes and omp is not working. A turn waiting for
  an answer does not count as working;
- another device starts a call in the same conversation.

A hang-up keeps the line until omp confirms it, because omp refuses a new call
while the old one closes. A call also counts as busy work: its agent is not
reaped, and a deploy waits for it.

`live_end` frames reach only a phone that has the conversation open. Everywhere
else the next renewal says that the call is over, and why.

## While you look around

The call lives outside the screens. In another chat a bar above the tabs leads
back to it or hangs up. A browser tab keeps the call in the background. The
Android app freezes a hidden page, so leaving Pulse there ends the call.

## In the transcript

A request passed to the agent is a `live-delegation` custom message. It shows as
the user's turn, marked **From a voice call**: the voice model wrote it, so it is
close to what was said but not word for word. Small talk the voice model
answers by itself appears only as the caption during the call.

## Limits

- The conversation must run in the daemon's own omp. The desktop link has no
  call signalling, so a chat open in a terminal refuses the call.
- WebRTC and the microphone need a secure context, like
  [dictation](dictation.md).
