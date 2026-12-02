import {
  type AudioEncoding,
  buildAudioFormat,
  buildCompactAudioFrame,
} from "./audio.js";
import { nablaWebSocket } from "../transport/client.js";

export type DictationLocale =
  | "ENGLISH_US"
  | "ENGLISH_UK"
  | "FRENCH_FR";

export interface DictatedText {
  type: "DICTATED_TEXT";
  text: string;
}

export interface AudioChunkAck {
  type: "AUDIO_CHUNK_ACK";
  ack_id: number;
}

export interface AsyncCorrection {
  type: "ASYNC_CORRECTION";
  suffix: string;
  replacement: string;
}

export type DictateServerMessage =
  | DictatedText
  | AudioChunkAck
  | AsyncCorrection
  | { type: string };

// dictate-ws supports a single dictation locale (unlike transcribe-ws, which takes
// an array of speech locales). Drives the locale picker on the page.
export const DICTATE_LOCALES: { value: DictationLocale; label: string }[] = [
  { value: "ENGLISH_US", label: "English (US)" },
  { value: "ENGLISH_UK", label: "English (UK)" },
  { value: "FRENCH_FR", label: "French (FR)" },
];

// #region dictate-messages
// The messages a client sends over dictate-ws.

export function buildDictateConfig(
  locale: DictationLocale,
  noteText: string,
  audioEncoding: AudioEncoding,
) {
  return {
    type: "CONFIG" as const,
    audio_format: buildAudioFormat(audioEncoding),
    // Audio chunks are sent as binary frames, not as AUDIO_CHUNK messages.
    binary_frame_format: "COMPACT" as const,
    dictation_locale: locale,
    // EXPLICIT means the provider dictates punctuation out loud ("period", "comma").
    punctuation_mode: "EXPLICIT" as const,
    // Tells the API the current text and where the caret is, so the first dictated
    // word is capitalised correctly and output is inserted at the caret. We keep the
    // caret at the end of the existing note with no selection, so dictation appends.
    text_field_context: {
      text: noteText,
      selection_start: noteText.length,
      selection_length: 0,
    },
    // Opts into server-side refinements of already-streamed text via ASYNC_CORRECTION.
    enable_async_corrections: true,
  };
}

// One audio chunk — PCM samples or a single Opus packet — as a binary frame.
// dictate-ws has a single audio stream: its index is always 0.
export function buildDictateAudioFrame(
  seqId: number,
  audio: Uint8Array,
): ArrayBuffer {
  return buildCompactAudioFrame(0, seqId, audio);
}

export const DICTATE_END_MESSAGE = {
  type: "END" as const,
};
// #endregion dictate-messages

export async function connectDictateWebSocket(): Promise<WebSocket> {
  return nablaWebSocket("/v1/core/user/dictate-ws", "dictate-protocol");
}
