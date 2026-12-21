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

export function localRecognition(transcribe) {
  return class {
    controller = new AbortController();
    async start() {
      try {
        this.context = new AudioContext();
        await this.context.resume();
        if (this.controller.signal.aborted) return;
        const stream = await navigator.mediaDevices.getUserMedia({audio:true});
        this.stream = stream;
        if (this.controller.signal.aborted) return this.release();
        await this.context.audioWorklet.addModule('/voice/capture.js');
        if (this.controller.signal.aborted) return;
        const rate = this.context.sampleRate;
        const node = new AudioWorkletNode(this.context,'marvin-capture');
        this.context.createMediaStreamSource(stream).connect(node);
        node.connect(this.context.destination);
        const samples = new Float32Array(rate*60);
        let length=0, voiced=0, last=0;
        this.finish = async () => {
          if (!this.finish) return;
          this.release();
          if (voiced < rate*.12) return this.onend?.();
          this.onstatus?.('Transcribing…');
          try {
            const text = await transcribe(pcm16(samples.subarray(0,length),rate),this.lang,this.controller.signal);
            if (text) this.onresult?.({results:[{0:{transcript:text},isFinal:true}]});
            this.onend?.();
          } catch (error) {
            if (!this.controller.signal.aborted) this.onerror?.({error:error.cause === 'uncertain-language' ? error.cause : 'transcription'});
          }
        };
        node.port.onmessage = ({data}) => {
          if (!this.finish) return;
          const block = data.subarray(0,samples.length-length);
          samples.set(block,length);
          length += block.length;
          let power=0;
          for (const v of block) power+=v*v;
          if (power > block.length*.000064) {
            voiced+=block.length;
            last=length;
          }
          if (length===samples.length || (voiced>=rate*.12 && length-last>rate*1.1)) this.finish();
          else if (voiced<rate*.12 && length>rate && length-last>rate*.5) {
            const keep=Math.floor(rate/2);
            samples.copyWithin(0,length-keep,length);
            length=keep;
            voiced=last=0;
          }
        };
        stream.getAudioTracks()[0].onended=()=>this.fail('audio-capture');
        this.onstart?.();
      } catch (error) {
        this.fail(error.name==='NotAllowedError'?'not-allowed':'audio-capture');
      }
    }

    fail(error) {
      this.release();
      if (!this.controller.signal.aborted) this.onerror?.({error});
    }

    release() {
      this.finish=null;
      this.stream?.getTracks().forEach(track=>track.stop());
      if (this.context && this.context.state!=='closed') this.context.close().catch(()=>{});
    }

    abort() {
      this.controller.abort();
      this.release();
    }
  };
}
