class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(Math.round(sampleRate / 50));
    this.used = 0;
  }

  process(inputs, outputs) {
    // Firefox can supply zero input channels during silence. Output is initially zero-filled.
    const samples = inputs[0]?.[0] ?? outputs[0][0];
    for (const sample of samples) {
      this.block[this.used++] = sample;
      if (this.used === this.block.length) {
        this.port.postMessage(this.block);
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor('marvin-capture', Capture);
