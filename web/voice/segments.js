// The capture worklet delivers 20 ms frames, independent of the device sample rate.
const historyFrames = 20;
const quietFrames = 30;
const tailFrames = 10;
const maxPreviews = 2;

export function playbackEcho(buffer, context, start = context.currentTime) {
  const output = buffer.getChannelData(0);
  const rate = buffer.sampleRate;
  const step = Math.max(1, Math.round(rate / 12000));
  return input => {
    const now = Math.round((context.currentTime - start) * rate);
    const end = Math.min(now,output.length) - input.length;
    const first = Math.max(0, now - Math.round(rate * .36));
    if (end < first) return false;
    let power = 0;
    for (let i=0; i<input.length; i+=step) power += input[i]*input[i];
    for (let offset=first; offset<=end; offset+=step) {
      let dot = 0, energy = 0;
      for (let i=0; i<input.length; i+=step) {
        const out = output[offset+i];
        dot += input[i]*out;
        energy += out*out;
      }
      if (dot*dot > .75*power*energy) return true;
    }
    return false;
  };
}

export class Segments {
  frames = [];
  voiced = 0;
  quiet = 0;
  speaking = false;
  continuing = false;
  previews = 0;
  floor = .001;

  constructor(onStart, onSegment, onPause) {
    this.onStart = onStart;
    this.onSegment = onSegment;
    this.onPause = onPause;
  }

  get active() {
    return this.speaking || this.continuing || this.voiced > 0;
  }

  push(frame, echo) {
    let power = 0;
    for (const sample of frame) power += sample*sample;
    const rms = Math.sqrt(power/frame.length);
    const above = rms > Math.max(.005, this.floor*3);
    const leaked = !this.speaking && above && echo?.(frame);
    if (!above && !this.speaking) this.floor += (rms-this.floor)*.06;
    this.frames.push(leaked ? new Float32Array(frame.length) : frame);
    if (above && !leaked) {
      this.preview?.cancel();
      this.preview = null;
      this.voiced++;
      this.quiet = 0;
    } else {
      this.quiet++;
      if (this.quiet >= 3) this.voiced = 0;
    }
    if (!this.speaking) {
      if (this.quiet >= quietFrames) this.continuing = false;
      if (this.frames.length > historyFrames) this.frames.shift();
      if (this.voiced < 5) return;
      this.speaking = true;
      this.onStart();
    }
    if (this.quiet >= quietFrames) this.flush();
    else if (this.frames.length >= 3000) this.flush(true);
    else if (this.quiet === tailFrames && this.onPause && this.previews < maxPreviews) {
      this.previews++;
      this.preview = this.onPause(this.samples());
    }
  }

  samples() {
    const frameSize = this.frames[0].length;
    const count = this.frames.length - Math.max(0,this.quiet-tailFrames);
    const samples = new Float32Array(count * frameSize);
    for (let i=0; i<count; i++) samples.set(this.frames[i],i*frameSize);
    return samples;
  }

  flush(continuing = false) {
    if (!this.speaking && this.voiced < 3) return;
    const preview = this.preview;
    const samples = preview ? null : this.samples();
    this.preview = null;
    this.previews = 0;
    this.frames = [];
    this.continuing = continuing;
    if (!continuing) this.quiet = 0;
    this.voiced = 0;
    this.speaking = false;
    this.onSegment(samples,preview);
  }
}
