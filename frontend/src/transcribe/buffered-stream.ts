import type { WebSocketInterface } from "../transport/websocket-interface.js";

// An audio chunk as it goes on the wire, with what the buffer needs to know about it.
interface BufferedFrame {
  seqId: number;
  durationMs: number;
  frame: ArrayBuffer;
}

export interface BufferStats {
  queued: number;
  inflight: number;
  totalAcked: number;
}

// #region buffered-audio-stream
// The server doesn't accept more than 10 seconds of audio in-flight (sent, not acked
// yet), so we stop sending at 9 seconds. The limit is on the audio duration, not on a
// number of chunks: a PCM chunk holds 100 ms here, an Opus packet 60 ms.
const MAX_UNACKED_AUDIO_MS = 9_000;

// The BufferedAudioStream is used to buffer audio chunks and replay them if the socket drops.
// So even in cases of network issues (disconnects or high latency), we keep the audio and
// we transcribe once the network is back.
export class BufferedAudioStream {
  private ws: WebSocketInterface;
  // Every chunk past the latest cumulative ACK, in send order. The first
  // `sentCount` are on the wire awaiting an ACK; the rest are waiting for a free
  // slot in the window. Acked chunks are dropped off the front; un-acked ones stay
  // so they can be replayed if the socket drops.
  private unacked: BufferedFrame[] = [];
  private sentCount = 0;
  private sentAudioMs = 0;
  private totalAcked = 0;
  private nextSeqId = 0;

  constructor(socket: WebSocketInterface) {
    this.ws = socket;
  }

  // Point at the new socket and replay the un-acked buffer.
  //
  // Limitation: this recovers only audio that was still un-acked when the socket dropped.
  // Audio the server already acked but hadn't yet turned into FINAL transcript items is
  // gone from the buffer (we drop chunks on ACK), so those finals aren't recovered on an
  // unexpected close. A production app would keep each audio chunk until the server's
  // TRANSCRIPTION_ACK covers it, and drop the draft transcript items on reconnect.
  reconnect(socket: WebSocketInterface): void {
    this.ws = socket;
    this.sentCount = 0;
    this.sentAudioMs = 0;
    this.pump();
  }

  // The caller builds the wire frame from the seq id we assign — sequencing is the
  // buffer's concern (ACKs reference it, replay relies on its order).
  send(durationMs: number, buildFrame: (seqId: number) => ArrayBuffer): void {
    const seqId = this.nextSeqId++;
    this.unacked.push({ seqId, durationMs, frame: buildFrame(seqId) });
    this.pump();
  }

  handlePacketAck(ack: { ack_id: number }): void {
    // ACKs are cumulative: ack_id acknowledges every chunk up to and including it.
    let acked = 0;
    while (
      acked < this.unacked.length &&
      this.unacked[acked].seqId <= ack.ack_id
    ) {
      acked++;
    }
    // Only sent chunks count toward the in-flight audio: after a reconnect, a late ACK
    // from before the drop can cover chunks that haven't been replayed yet.
    for (const frame of this.unacked.slice(0, Math.min(acked, this.sentCount))) {
      this.sentAudioMs -= frame.durationMs;
    }
    this.unacked.splice(0, acked);
    this.sentCount = Math.max(0, this.sentCount - acked);
    this.totalAcked += acked;
    this.pump();
  }

  getStats(): BufferStats {
    return {
      queued: this.unacked.length - this.sentCount,
      inflight: this.sentCount,
      totalAcked: this.totalAcked,
    };
  }

  // Send chunks until the un-acked window is full (or we run out, or the socket
  // isn't open). While the socket is closed this is a no-op and chunks pile up in
  // `unacked` for the next replay.
  private pump(): void {
    while (
      this.ws.readyState === WebSocket.OPEN &&
      this.sentAudioMs < MAX_UNACKED_AUDIO_MS &&
      this.sentCount < this.unacked.length
    ) {
      const { frame, durationMs } = this.unacked[this.sentCount];
      this.ws.send(frame);
      this.sentCount++;
      this.sentAudioMs += durationMs;
    }
  }
}
// #endregion buffered-audio-stream
