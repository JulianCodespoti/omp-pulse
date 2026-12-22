# Dictation

Tap the microphone in a conversation or a new chat. **Done** puts the words in
the draft. Only **Send** submits it. Cancelling a recording discards the spoken
words and leaves the original draft and photos alone.

## While you look around

On Android you can pause to think, open a screenshot, zoom in and keep talking.
Done works in the image viewer too. The keyboard stays closed. Editing a live
word ends recognition and keeps your correction.

If you open another chat, the microphone still belongs to the chat you started
in. Pulse hides the words in the other chat. If you replace a draft while its
transcription is pending, Pulse keeps the transcript separately for you to
copy or insert. Leaving Pulse stops the microphone. Returning never switches
it back on without a tap.

## Where recognition runs

The Android app uses `SpeechRecognizer`. It prefers on-device recognition on
Android 12 and later. Otherwise Android's configured speech service handles the
audio and may use the network. Android can report a final phrase, no match or
a speech timeout during a pause. Pulse keeps the words and starts listening
for the next phrase, with a fresh ID to reject late callbacks. After Done,
Pulse waits up to 1.5 seconds for the last result. If it has only a partial
result, it flags the text for review.

Browsers and devices without native recognition record audio for the paired
daemon. This path returns text after recording stops. The browser keeps up to
15 minutes of audio in memory. It splits the recording into four-minute files
so the decoder's five-minute limit never cuts off the end. Pulse transcribes
the files in order when you finish. `POST /api/transcribe`
hands the recording to `src/server/asr.rs`, which decodes it with ffmpeg to
16 kHz mono and passes it to a Python sidecar (`src/server/asr-server.py`)
running NVIDIA Parakeet 0.6B int8 through sherpa-onnx. The daemon processes the
audio locally and needs no new Rust dependency.

The sidecar exists only around dictation: the phone calls `POST /api/transcribe/warm`
as recording starts so the model load overlaps the speech, `/api/transcribe` spawns
it itself if that was missed, and it is reaped after 3 minutes idle because it holds
~1.3 GiB resident. Spawning happens under the same lock that serializes requests:
dictation is one-at-a-time per person, so a mutex is simpler and more predictable
than a correlation map, and concurrent callers never start a second model.

The upload has its own deadline, 30 s plus the audio's length (the shared request
deadline covers reads only). Cancelling the upload, the deadline, or a failure keeps
the recording so Retry can post it again without speaking again; a new recording, a
send, dismissing the notice or leaving that chat drops it. Retry only inserts the
transcript.

If the upload fails after you switch chats, Pulse can offer Retry when you
return. It holds up to three recordings in memory for up to five minutes, with an
8 MiB limit per recording. Clearing offline data or closing the app removes them.
Android's native recogniser returns text, not audio, so this retry applies
only to browser recordings.

Browser dictation needs a secure context, so it is unavailable on a plain-HTTP origin; see
[web-client.md](web-client.md#https-is-a-feature-not-a-detail).

## Why Parakeet and not Whisper

Measured rather than assumed: on the Open ASR Leaderboard English sets Parakeet
averages 5.91% WER against Whisper large-v3's ~7.4%, at a third of the parameters. On
a laptop CPU (Core Ultra 9 285H, 6 threads) it decodes 7.4 s of speech in 0.45 s
warm, and the full round trip through the daemon is 0.55 s. The deciding property is
structural, though: a transducer cannot emit tokens without audio evidence, so it
does not invent sentences during the silence that starts and ends every recording.
Whisper's decoder can, and does, and the output here is about to instruct a coding
agent.

## Licensing

Model weights are CC-BY-4.0 and are downloaded by `omp-pulse asr install`, never
bundled, so the binary itself carries no CC-BY material.
