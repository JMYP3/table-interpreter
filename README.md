# Le Gist

(The repository is still called table-interpreter.) A personal iPhone app that listens to a French conversation around a table and
interprets it into English in the wearer's AirPods, privately, and translates
their English replies back into French. Not for the App Store.

Status: design and testing. A browser test page exists (see "Test page"); the iPhone app does not yet.

## What it must do

Agreed so far:

- **Listen:** capture 4 to 6 people talking French at a table and play an
  English interpretation in the AirPods, as close to real time as possible.
- **Interpret, do not transliterate:** convey what people mean in natural
  English (idiom, slang, tone), using the recent conversation as context.
- **Never invent:** speech that was not heard clearly is skipped or flagged,
  not guessed.
- **Tell speakers apart where possible:** a distinct voice per person when the
  transcription can separate them. The first tests say it often cannot (see
  "What the tests have shown"), so nothing may depend on the label being
  right. Remembering names across visits is a nice-to-have for later.
- **Ignore the television:** a TV or radio in the room must not be interpreted
  as if it were someone at the table.
- **Learn from mistakes:** one tap flags an interpretation as wrong and saves
  the French that was heard and the English that was given. Flagged items are
  reviewed afterwards and feed a personal glossary (family names, places,
  slang the family uses) that both the transcription and the interpreter are
  given.
- **Affordable for occasional use:** three or four evenings a year, pay as you
  go, with the running cost visible.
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

## What the tests have shown

Batch transcription of three recorded meals with Soniox
(`tools/transcribe_batch.py`), scored against the human transcripts:

| Recording | People | Voices Soniox found | Speaker agreement | Word error rate |
|---|---|---|---|---|
| ESLO2_REPAS_1330, 5 minutes | 4 | 2 | 87% | 28% |
| ESLO2_REPAS_1266, 21 minutes, TV on | 5 | 3 | 54% | 57% |
| ESLO2_REPAS_1268, 22 minutes, fast talkers | 5 | 3 | 66% | 39% |

- **The words are mostly right.** The error rates look worse than the text
  reads: they count overlapping speech, word order between overlapping
  speakers, and tidied grammar ("ce n'est pas" for a spoken "c'est pas") as
  errors. Some real mishearings do change the meaning ("elle est en
  plastique" heard as "elle est en place"), so the interpreter must be
  cautious with words the transcription was unsure of.
- **Speaker separation is not reliable.** Family members with similar voices
  are merged. These are quiet single-microphone recordings from around 2008,
  so a modern phone on the table may do better; that needs a real recording
  to find out.
- **A television is transcribed as a person.** In the second recording a news
  bulletin was picked up word for word, about a quarter of everything heard.
  The score for that recording is not meaningful because of it.

These are batch results. Live transcription is tested on the phone or PC.

Slang and idiom checks are in `testdata/slang/cases.json`: phrases seen going
wrong in other apps (for example "boîte" for a company, "ça me saoule", "se
la péter", "relou", "teubé"), each with trap sentences where the literal
meaning is the right one. Run them through the interpreter instructions and
score the output with `python3 tools/check_slang.py <output.tsv>`. First
results (`testdata/slang/results/`): Haiku, Sonnet and Opus all gave the right
meaning for every one of the 59 sentences, traps included. So on clean text
the interpreter is not the weak point for slang.

The hearing is. Of 68 colloquial words spoken in the two full meals, the
transcription caught about two thirds; the rest came out as an ordinary word
that sounds similar ("du fric" heard as "du fruit", "la merde c'est toi" as
"ma mère, c'est toi"), often where people were talking over each other.
Giving Soniox the glossary in `glossary/transcription_context.json` recovered
three more of them (49 heard against 46, none lost), including "vénère". That
is a small sample, but it supports feeding flagged words back into the
glossary.

## Cost

`python3 tools/costs.py report` prints what the tests have cost so far and a
projection for one evening. Every test that uses a paid service adds a line to
`costs/log.csv`; prices are in `costs/prices.json`. All of it is an estimate at
list price. The real figures are the Usage page in the Soniox console and the
billing page in the Claude Console.

Projection for a three-hour evening, as of 21 December 2026 (not yet measured):

| | Estimate |
|---|---|
| Transcription (Soniox, live) | about £0.30 |
| Interpreting on Claude Opus 5.5 | about £7 (range £4 to £12) |
| Interpreting on Claude Sonnet 5.5 | about £2 (range £2 to £4) |
| Interpreting on Claude Haiku 5.5 | about £0.15 |
| Voice in the ear (the phone's own voices) | free |

The interpreting figures assume the app reuses the conversation context
between calls (prompt caching). Without that the Opus figure would be about
£39, so the test page must confirm from the reported usage that the reuse is
working.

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

The interpreter instructions being tuned are in `prompts/interpreter.md`. The
test page uses that file as it is.

## Test page

`docs/index.html` is a single self-contained page for a phone or PC browser. It
listens through the microphone, or plays a recording (one of the test meals,
streamed from the public archive, or a file on the device), and shows what was
meant in English, from the chosen interpreter: a Claude model, or one of
OpenAI's GPT-6 models (Astra, Sol, Luna) for comparison.

The conversation is shown as English only, grouped by voice, so that as much of
it as possible stays on screen. Tapping a line shows the French as Soniox heard
it (unclear words underlined), how long it took, and a "wrong?" link that saves
the line and an optional correction on the device. Scrolling back to read stops
the page following the conversation; a button then offers the way back to the
newest line. A setting shows the French and the skipped lines under everything,
for checking with a French speaker.

The round button starts and stops it. Its glow follows the sound it is hearing,
a streak circles it while Claude is working, and the dots around it are the
voices: an empty one for each person expected, filled in as Soniox tells voices
apart. Beside it are the typical delay from the end of the French to the
English appearing, and what a three-hour evening would cost at the rate so far.

Settings (the button at the top right) holds:

- the API keys (Soniox, and Claude or OpenAI depending on the interpreter
  chosen), the interpreter (Sonnet 5.5 unless changed) and what to listen to;
- sound: which microphone to use and which one is in use, a sensitivity
  control (a boost with a limiter, so quiet voices are lifted without loud
  ones clipping; it lifts background noise equally), the device's own noise
  reduction (off unless chosen: it is made for one close voice), and the
  volume of the read-aloud English and of recordings;
- the name shown at the top, if the listener wants one of their own in place
  of Le Gist, kept on the device;
- how many people are speaking French, and optionally their first names. The
  interpreter is told, the dots show the number, and Soniox is told who is
  taking part in the context it is given before listening starts (it has no
  setting for an exact number of voices; whether this helps it tell voices
  apart is Soniox's claim and is not yet measured here). The names are also
  sent as words to listen out for. They are kept on the device, counted in the
  log and never written to it. With 1 (a one-to-one conversation) the voice
  labels are ignored: every French line is the same person, English is the
  listener, and short answers such as "ouais" are interpreted, not dropped as
  filler;
- "favour telling voices apart over speed": turns off Soniox's end-of-speech
  detection, which Soniox says gives its most accurate voice labels. Turns are
  then closed by the other rules in `turns.js`, and the English may arrive
  later. The number of voices told apart is shown with the session's figures
  and in the log, so the two settings can be compared on the same recording.
  Not yet measured on the real service;
- hidden voices. Tapping a line and then "hide voice" hides every line from
  that voice, such as a television, and stops sending that voice for
  interpreting. Undo is offered at once, and Settings lists the hidden voices
  with a way to bring each back. If Soniox has merged that voice with a real
  person, that person is hidden too. Voice numbers belong to one listening
  stream, so if the stream has to start afresh nothing is hidden any more;
- the glossary: the built-in list of slang plus the listener's own words and
  names, each with an optional meaning. Every entry is sent to Soniox to listen
  out for. Only the listener's own entries, and any with a meaning, are given
  to the interpreter, as notes to use when they fit. With nothing added, the
  interpreter's instructions are exactly `prompts/interpreter.md`;
- the flagged lines, the session's cost so far, and a technical log.

The API keys are typed into the page, stored only in that browser, and each is
sent only to its own service: Soniox, Anthropic or OpenAI. The conversation
goes to Soniox and to whichever interpreter is chosen, and to nobody else. The
page loads no outside scripts, and its content security policy only lets it
connect to those three services.

The GPT interpreters have been checked only against a stand-in built from
OpenAI's published SDK, not against OpenAI's real service: that needs an OpenAI
API key on the phone. They are asked for the least reasoning they allow (a
level a model refuses is not asked for again), because reasoning before each
answer is what makes a large model slow here; Astra is reported not to allow
none. Their costs are worked out from prices reported by third parties
(`costs/prices.json`), not from OpenAI's own list.

It is a test bench. It does not yet translate English replies into French, and
in Safari on an iPhone the browser decides which microphone and speaker are
used, which is why the real app has to be native.

How it works, in `web/src/`:

- `pcm-source.js` captures the microphone or a playing recording as 16 kHz audio.
- Soniox's official browser kit streams it and returns words as they are heard.
- `turns.js` joins the word pieces into turns: a new turn at a change of voice
  or language, at a sentence end, after a pause, or when Soniox signals the
  speaker has stopped. Fillers are shown but not sent on; English is assumed to
  be the wearer. Words Soniox was unsure of (confidence under 0.6) are marked.
- `glossary.js` keeps the glossary and turns it into Soniox's list of words and
  the interpreter's notes.
- `interpreter.js` sends turns to Claude or to OpenAI with that company's
  official SDK, one request at a time; turns that arrive meanwhile go together
  in the next request. Each request carries the conversation so far, which only
  grows at the end so that it is reused at the cache-read price.

To change and rebuild it:

```
cd web
npm install
npm test        # unit checks, build, then browser checks
```

The browser checks run the built page against stand-ins for Soniox and Claude:
the Soniox stand-in replays a saved transcription of a test clip in step with
the audio, and the Claude stand-in checks every request and answers in the
expected format. They need `testdata/clips/ESLO2_REPAS_1330_600-900.wav` and
its saved transcription (made by the commands under "Test data"). They show the
page's own logic works. Whether the real services accept what it sends is only
known once it has been run on a real device with real keys.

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

```
python3 tools/transcribe_batch.py testdata/clips/ESLO2_REPAS_1330_600-900.wav
```

transcribes a clip with Soniox in batch mode and scores it against the
reference. It needs a Soniox key in `SONIOX_API_KEY`, or a cloud session with
the key saved for `api.soniox.com`.
