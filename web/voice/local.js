import {Segments, playbackEcho} from './segments.js';

function pcm16(samples, rate) {
  const pcm = new Int16Array(Math.floor(samples.length * 16000 / rate));
  for (let i=0; i<pcm.length; i++) {
    const start = Math.floor(i*rate/16000);
    const end = Math.max(start+1,Math.floor((i+1)*rate/16000));
    let sum = 0;
    for (let j=start;j<end;j++) sum += samples[j];
    pcm[i] = Math.round(Math.max(-1,Math.min(1,sum/(end-start))) * 32767);
  }
  return pcm;
}

export function localRecognition(transcribe, language = () => undefined) {
  return class {
    duplex = true;
    controller = new AbortController();
    queue = [];
    decoding = false;
    closing = false;
    failed = false;
    parts = [];

    get busy() {
      return this.decoding || this.segments?.speaking;
    }

    monitorPlayback(buffer, context, start) {
      if (buffer?.getChannelData && buffer.sampleRate === this.context?.sampleRate) {
        this.echo = playbackEcho(buffer,context,start);
      }
    }

    async decode() {
      if (this.decoding) return;
      this.decoding = true;
      const {signal} = this.controller;
      while (this.queue.length && !signal.aborted) {
        const {pcm,lang} = this.queue.shift();
        this.onstatus?.('Transcribing…');
        let text;
        try {
          text = await transcribe(pcm,lang,signal);
        } catch (error) {
          if (signal.aborted) return;
          this.failed = true;
          this.onwarning?.(error.cause === 'uncertain-language' ? error.cause : 'transcription');
        }
        if (signal.aborted) return;
        if (text?.trim()) this.parts.push(text.trim());
        if (this.dictating) this.deliver();
      }
      this.decoding = false;
      if (signal.aborted) return;
      if (!this.segments.active) this.deliver();
      if (!this.closing) this.onstatus?.('');
      this.done?.(!this.failed);
    }

    deliver() {
      const transcript = this.failed && !this.dictating ? '' : this.parts.join(' ');
      this.parts = [];
      if (!this.dictating) this.failed = false;
      if (transcript) this.onresult?.({results:[{0:{transcript},isFinal:true}]});
    }

    async start() {
      try {
        this.context = new AudioContext();
        await this.context.resume();
        if (this.controller.signal.aborted) return;
        const stream = await navigator.mediaDevices.getUserMedia({
          audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1}
        });
        this.stream = stream;
        if (this.controller.signal.aborted) return this.release();
        await this.context.audioWorklet.addModule('/voice/capture.js');
        if (this.controller.signal.aborted) return;
        const rate = this.context.sampleRate;
        const node = this.node = new AudioWorkletNode(this.context,'marvin-capture');
        this.context.createMediaStreamSource(stream).connect(node);
        node.connect(this.context.destination);
        this.segments = new Segments(()=>{
          this.echo = null;
          this.onspeechstart?.();
        }, samples=>{
          if (this.queue.length >= 8) return this.fail('transcription');
          this.queue.push({pcm:pcm16(samples,rate),lang:language() ?? this.lang});
          this.decode();
        });
        node.port.onmessage = ({data}) => {
          this.segments.push(data,this.echo);
          if (!this.dictating && !this.decoding && !this.segments.active && (this.parts.length || this.failed)) {
            this.deliver();
          }
        };
        stream.getAudioTracks()[0].onended=()=>this.fail('audio-capture');
        this.onstart?.();
      } catch (error) {
        this.fail(error.name==='NotAllowedError'?'not-allowed':'audio-capture');
      }
    }

    finish() {
      if (this.closing) return this.finishing;
      this.closing = true;
      this.release();
      this.segments?.flush();
      if (this.controller.signal.aborted) this.finishing = Promise.resolve(false);
      else if (this.decoding) this.finishing = new Promise(resolve=>{this.done=resolve});
      else this.finishing = Promise.resolve(!this.failed);
      return this.finishing;
    }

    fail(error) {
      if (this.controller.signal.aborted) return;
      this.abort();
      this.onerror?.({error});
    }

    release() {
      if (this.node) this.node.port.onmessage = null;
      this.stream?.getTracks().forEach(track=>{track.onended=null;track.stop()});
      this.stream = null;
      if (this.context && this.context.state!=='closed') this.context.close().catch(()=>{});
    }

    abort() {
      this.controller.abort();
      this.queue = [];
      this.done?.(false);
      this.release();
    }
  };
}
