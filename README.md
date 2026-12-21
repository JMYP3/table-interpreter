# Table Interpreter

A personal iPhone app that listens to a French conversation around a table and
interprets it into English in the wearer's AirPods, privately, and translates
their English replies back into French. Not for the App Store.

Status: design. No app code yet.

## What it must do

Agreed so far:

- **Listen:** capture 4 to 6 people talking French at a table and play an
  English interpretation in the AirPods, as close to real time as possible.
- **Interpret, do not transliterate:** convey what people mean in natural
  English (idiom, slang, tone), using the recent conversation as context.
- **Never invent:** speech that was not heard clearly is skipped or flagged,
  not guessed.
- **Tell speakers apart:** a distinct voice per person. Remembering names
  across visits is a nice-to-have for later.
- **Reply:** translate the wearer's English into French. Default output is
  aloud from the phone speaker, with an option to hear it in the ear instead.
  Triggered automatically (English speech is assumed to be the wearer) or by a
  button.
- **Cloud services are acceptable.**

## How it is expected to work

```
iPhone mic on the table
  -> streaming transcription with speaker labels and language detection
  -> translation by a language model (rolling context, glossary of names)
  -> speech in the AirPods (one voice per speaker)
  -> live transcript on screen
```

The text layer in the middle is deliberate. Speech-to-speech translation models
are faster, but they cannot label speakers, cannot be told how to translate,
and give no place to filter out misheard audio.

Real mealtime recordings (see `testdata/SOURCES.md`) set the constraints:
about 160 to 220 words a minute, a new segment of speech every two seconds or
so, roughly a quarter to a third of segments under one second, and a similar
share spoken over someone else. A voice in the ear cannot keep up with that
word for word, so the interpretation has to drop back-channel noise ("hm",
"ouais"), merge fragments into thoughts and condense when it falls behind,
while the on-screen transcript stays fuller.

Components are not chosen yet and will be picked by testing against the
recordings. Current candidates: Soniox for transcription with speaker labels
and Claude for translation. The voice provider is undecided.

## Building without a Mac

The target phone is an iPhone 16 Pro Max with AirPods Pro, a Windows PC and a
free Apple ID.

1. **Web prototype first**, to get the pipeline and translation quality right
   in a fast loop. Safari is not expected to allow the phone microphone while
   AirPods are connected, or speech from the phone speaker, so this is a test
   bench and not the final app.
2. **Native app**, built on GitHub's hosted Macs and sideloaded from the PC
   with a free Apple ID (re-signed every 7 days). This gives the audio control
   the app needs. Still to be proven on the phone.

## Where each part can be tested

The cloud sessions used to build this cannot open the live streaming connection
that real-time transcription needs, and cannot hold a Claude API key. So:

- **In a cloud session:** batch transcription of the recordings (accuracy and
  speaker separation), and translation wording, using the Claude models the
  session already has.
- **On the phone or PC:** everything live, in a test page that holds the keys
  in the browser. Real speed and cost are measured there.

The interpreter instructions being tuned are in `prompts/interpreter.md`.

## Test data

```
python3 tools/fetch_testdata.py list
python3 tools/fetch_testdata.py fetch                      # core recordings
python3 tools/fetch_testdata.py clip ESLO2_REPAS_1330 600 900
```

`fetch` downloads the audio and reference transcripts and writes timed,
speaker-labelled segments to `testdata/parsed/`. `clip` cuts a 16 kHz mono WAV
plus its matching reference segments (needs ffmpeg). Nothing downloaded is
committed. Licences and citations are in `testdata/SOURCES.md`.
