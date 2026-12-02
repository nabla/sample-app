import type { AudioEncoding } from "../api/audio.js";
import { isOpusEncodingSupported } from "../audio/audio-encoder.js";

// The "Audio encoding" picker of the in-depth pages. Opus is the default; where the
// browser can't encode it, the option is disabled and PCM is selected instead.

function audioEncodingSelect(): HTMLSelectElement {
  return document.getElementById("audio-encoding") as HTMLSelectElement;
}

export async function initAudioEncodingSelect(): Promise<void> {
  if (await isOpusEncodingSupported()) {
    return;
  }
  const select = audioEncodingSelect();
  const opusOption = select.querySelector<HTMLOptionElement>(
    'option[value="OPUS"]',
  );
  if (opusOption) {
    opusOption.disabled = true;
    opusOption.textContent = "Opus — not supported by this browser";
  }
  select.value = "PCM_S16LE";
}

export function readAudioEncodingSelection(): AudioEncoding {
  return audioEncodingSelect().value as AudioEncoding;
}
