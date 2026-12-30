# Transponder

Take a photo of a page and have it read aloud.

- **Capture**: photograph pages or bring in pictures, flag the ones to read, and choose the voice before anything is made.
- **Listen**: play recordings, with the words lighting up as they are read.
- **Library**: recordings by book and tag, with search across every word.

Apple's Vision framework (the engine behind Live Text) reads the photos. Google's Gemini text-to-speech makes the recordings.

This repo holds only the app and its engine (`worker/`). Photos, words and recordings live in a separate private repo.
HEIC photos are opened with [heic-to](https://github.com/hoppergee/heic-to) (LGPL-3.0, in `assets/vendor/`).
