# Voice calls

`/live` starts a call, in a chat or as the first thing in a new one. No button
in a chat does: a call bills by the minute, so it takes a typed command. omp
listens, works in the same conversation and answers aloud. A bar takes the
message box's place until the call ends.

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
back to it or hangs up. A browser tab keeps the call in the background.

A WebRTC connection made with one offer does not survive a change of network,
such as a phone leaving its Wi-Fi. The page then places the call again in the
same chat for up to a minute. omp gives the new call the conversation so far.

## On Android

From Android 14 the app makes the call one the phone knows about
(`TelecomCall.java`, through `VoiceCallPlugin.java`):

- A car or headset shows it, carries its sound and can hang it up or mute it.
  Hands-free Bluetooth sends a number, not a name, so the car may show the call
  without one.
- `CallService` is a `phoneCall|microphone` foreground service, so the call
  goes on with the screen locked or another app in front. Its notification has
  **Hang up**. `OmpShellActivity` leaves the hidden page running meanwhile and
  pauses it when the call ends.
- Answering a phone call ends the omp call. It bills by the minute, so it does
  not wait on hold.
- Telecom owns audio routing. Do not call `setCommunicationDevice` or
  `startBluetoothSco`. Without a car or headset the call starts on the speaker;
  the call bar offers the other places when there are any.

On older Android, `start` answers `carried: false`. The page is frozen when
hidden there, so leaving Pulse ends the call.

**Call omp** on the home-screen widget and in the app icon's menu calls
Director, which knows about every chat. Both go through `CallActivity`, which is
not exported. INVARIANT: no link may start a call. Any app or web page can open
one, and a call switches the microphone on and costs money.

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
