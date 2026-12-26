// AudioWorklet processor that forwards raw PCM to the page (piece 8).
// ---------------------------------------------------------------------------
// Used by mining.js captureCueAudio to tap a subtitle cue's audio as it plays.
// MediaRecorder can only emit Opus-in-WebM, which AnkiMobile can't play, so we
// take the samples ourselves and encode them on the page instead.
//
// Runs on the audio rendering thread: no allocation beyond the copy, no
// blocking work. It just hands frames back over the port and gets out of the
// way.
//
// It declares ONE output and never writes to it. That is deliberate. Web Audio
// rendering is pulled backwards from the destination, so a node with no path to
// ctx.destination is not reliably processed — process() simply never fires and
// nothing is captured. So mining.js connects this node to the destination to
// keep it in the pull graph, and the untouched output stays silent (the spec
// zero-fills output buffers on every call). The media source itself is only
// ever connected to THIS node, never to the destination, so the clip is still
// never played out loud.
"use strict";

class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this._stopped = false;
    this.port.onmessage = (e) => {
      if (e.data === "stop") this._stopped = true;
    };
  }

  // outputs is left untouched on purpose — see the note at the top of the file.
  process(inputs) {
    if (this._stopped) return false; // let the node be collected

    const input = inputs[0];
    // No input connected yet, or a silent render quantum before playback
    // starts — keep the processor alive either way.
    if (!input || !input.length || !input[0]) return true;

    // Channel 0 only. Mined clips are speech; mono halves the size and Anki
    // plays it back the same way.
    const channel = input[0];
    // The buffer is reused by the engine between quanta, so it must be copied
    // before being handed off.
    const copy = new Float32Array(channel.length);
    copy.set(channel);
    this.port.postMessage(copy, [copy.buffer]);
    return true;
  }
}

registerProcessor("kazura-pcm-tap", PcmTap);
