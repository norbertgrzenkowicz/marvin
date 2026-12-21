export function level(samples) {
  let power = 0;
  for (const sample of samples) power += sample * sample;
  const db = 10 * Math.log10(power / samples.length);
  return Math.max(0, Math.min(1, (db + 52) / 40));
}

export function startMeter(canvas, browser = globalThis.navigator, shared) {
  let closed = false, stream, context, timer;
  const release = input => input?.getTracks().forEach(track => track.stop());
  function stop() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    if (!shared) {
      release(stream);
      context?.close().catch(() => {});
    }
    if (canvas) canvas.hidden = true;
  }
  async function listen() {
    if (!canvas || !browser?.mediaDevices?.getUserMedia) return;
    const input = shared?.stream ?? await browser.mediaDevices.getUserMedia({ audio: true });
    if (closed) return release(input);
    stream = input;
    stream.getAudioTracks()[0].addEventListener('ended', stop, {once:true});
    context = shared?.context ?? new (globalThis.AudioContext || globalThis.webkitAudioContext)();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(analyser);
    await context.resume();
    if (closed) return;
    const samples = new Float32Array(analyser.fftSize);
    const history = new Float32Array(160);
    const pen = canvas.getContext('2d');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    canvas.hidden = false;
    function draw() {
      const {clientWidth:w, clientHeight:h} = canvas;
      const scale = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(w*scale) || canvas.height !== Math.round(h*scale)) {
        canvas.width = Math.round(w*scale);
        canvas.height = Math.round(h*scale);
        pen.setTransform(scale,0,0,scale,0,0);
      }
      analyser.getFloatTimeDomainData(samples);
      history.copyWithin(0,1);
      history[history.length-1] = level(samples);
      pen.clearRect(0,0,w,h);
      pen.fillStyle = getComputedStyle(canvas).color;
      const count = Math.min(history.length,Math.floor(w/6));
      for (let i=0;i<count;i++) {
        const value = history[history.length-count+i];
        const size = 3 + value*(h-5);
        pen.globalAlpha = 0.42 + value*0.58;
        pen.beginPath();
        pen.roundRect((i+0.5)*w/count-1.5,(h-size)/2,3,size,1.5);
        pen.fill();
      }
    }
    draw();
    timer = setInterval(draw,reduced ? 150 : 50);
  }
  listen().catch(stop);
  return stop;
}
