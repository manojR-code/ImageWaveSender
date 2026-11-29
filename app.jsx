const { useState, useRef, useEffect } = React;

const SYMBOL_OPTIONS = [50, 80, 120, 200];

function Field({ label, children }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

function Sender() {
  const [img, setImg] = useState(null);
  const [w, setW] = useState(32);
  const [h, setH] = useState(32);
  const [symMs, setSymMs] = useState(80);
  const [terms, setTerms] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const canvasRef = useRef(null);
  const pixels = useRef(null);
  const audio = useRef(null);

  useEffect(() => {
    if (!img) return;
    pixels.current = AcousticCodec.imageToGray(img, w, h);
    AcousticCodec.drawGray(canvasRef.current, pixels.current, w, h);
  }, [img, w, h]);

  useEffect(() => () => stop(), []);

  function onFile(e) {
    const file = e.target.files[0];
    if (!file) return;
    const im = new Image();
    im.onload = () => {
      setH(Math.max(1, Math.min(255, Math.round((32 * im.height) / im.width))));
      setW(32);
      setImg(im);
    };
    im.src = URL.createObjectURL(file);
  }

  const clamp = (v) => Math.max(1, Math.min(255, Number(v) || 1));
  const seconds = ((12 + 2 + w * h) * symMs) / 1000;

  function stop() {
    if (audio.current) {
      audio.current.ctx.close();
      clearInterval(audio.current.timer);
      audio.current = null;
    }
    setPlaying(false);
    setProgress(0);
  }

  function transmit() {
    const ctx = new AudioContext();
    const data = AcousticCodec.encode(pixels.current, w, h, ctx.sampleRate, symMs, terms);
    const buf = ctx.createBuffer(1, data.length, ctx.sampleRate);
    buf.copyToChannel(data, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const total = data.length / ctx.sampleRate;
    const timer = setInterval(() => setProgress(Math.min(1, ctx.currentTime / total)), 200);
    src.onended = stop;
    audio.current = { ctx, timer };
    setPlaying(true);
    src.start();
  }

  return (
    <section className="panel">
      <h2>Send an image</h2>
      <p className="hint">Each pixel (0–255 brightness) becomes one tone. Start the receiver on the other device first.</p>
      <input type="file" accept="image/*" onChange={onFile} />

      <div className="row">
        <Field label="Width (px)">
          <input type="number" min="1" max="255" value={w} onChange={(e) => setW(clamp(e.target.value))} />
        </Field>
        <Field label="Height (px)">
          <input type="number" min="1" max="255" value={h} onChange={(e) => setH(clamp(e.target.value))} />
        </Field>
        <Field label="Tone length">
          <select value={symMs} onChange={(e) => setSymMs(Number(e.target.value))}>
            {SYMBOL_OPTIONS.map((m) => <option key={m} value={m}>{m} ms</option>)}
          </select>
        </Field>
        <Field label="Fourier terms">
          <select value={terms} onChange={(e) => setTerms(Number(e.target.value))}>
            <option value={1}>1 (pure sine)</option>
            <option value={2}>2 harmonics</option>
            <option value={3}>3 harmonics</option>
          </select>
        </Field>
      </div>

      <div className="preview">
        <canvas ref={canvasRef} width="32" height="32" />
        {!img && <p className="empty">Choose an image to see its grayscale preview.</p>}
      </div>

      <p className="meta">Transmission time: {Math.floor(seconds / 60)} min {Math.round(seconds % 60)} s</p>
      <div className="bar"><i style={{ width: `${progress * 100}%` }} /></div>
      {playing
        ? <button onClick={stop}>Stop</button>
        : <button disabled={!img} onClick={transmit}>Transmit sound</button>}
    </section>
  );
}

const STATUS_TEXT = {
  idle: 'Not listening.',
  listening: 'Listening for the start signal…',
  receiving: 'Start signal found. Receiving pixels…',
  done: 'Image received.'
};

function Receiver() {
  const [status, setStatus] = useState('idle');
  const [symMs, setSymMs] = useState(80);
  const [size, setSize] = useState(null);
  const [count, setCount] = useState(0);
  const [error, setError] = useState('');
  const [url, setUrl] = useState('');
  const canvasRef = useRef(null);
  const rt = useRef(null);

  useEffect(() => () => stopListening(), []);

  async function startListening() {
    onSymbol: (s) => {
      if (specRef.current) drawSpectrum(specRef.current, s);
      let label = s.idx === 0 ? 'width' : s.idx === 1 ? 'height' : 'pixel';
      if (s.idx >= 2 && dims) {
        const p = s.idx - 2;
        label = `pixel (${p % dims.w}, ${Math.floor(p / dims.w)})`;
      }

      // ADD THIS LINE:
      console.log(`tone ${s.idx} | ${label} | ${s.freq.toFixed(1)} Hz -> pixel ${s.level} | strength ${(s.peak / (s.mean || 1)).toFixed(1)}x`);

      rows.push({ idx: s.idx, label, freq: s.freq, level: s.level, snr: s.peak / (s.mean || 1) });
      if (rows.length > 20) rows.shift();
      setLog(rows.slice().reverse());
    },
      setError(''); setSize(null); setCount(0); setUrl('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      });
      const ctx = new AudioContext();
      const decoder = new AcousticCodec.Decoder(ctx.sampleRate, symMs, {
        onStatus: setStatus,
        onHeader: (w, h) => {
          const c = canvasRef.current;
          c.width = w; c.height = h;
          const g = c.getContext('2d');
          g.fillStyle = '#808080';
          g.fillRect(0, 0, w, h);
          setSize({ w, h });
        },
        onPixel: (x, y, v, n) => {
          const g = canvasRef.current.getContext('2d');
          g.fillStyle = `rgb(${v},${v},${v})`;
          g.fillRect(x, y, 1, 1);
          setCount(n);
        },
        onDone: () => {
          setUrl(canvasRef.current.toDataURL('image/png'));
          stopListening(true);
        }
      });
      const mic = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const mute = ctx.createGain();
      mute.gain.value = 0; // keep the graph running without echoing the mic
      proc.onaudioprocess = (e) => decoder.feed(e.inputBuffer.getChannelData(0));
      mic.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
      rt.current = { ctx, stream, proc };
    } catch (err) {
      setStatus('idle');
      setError('Microphone unavailable. Allow access and open the page over HTTPS or localhost.');
    }
  }

  function stopListening(keepStatus) {
    const r = rt.current;
    if (r) {
      r.proc.onaudioprocess = null;
      r.stream.getTracks().forEach((t) => t.stop());
      r.ctx.close();
      rt.current = null;
    }
    if (keepStatus !== true) setStatus('idle');
  }

  const listening = status === 'listening' || status === 'receiving';
  const pct = size ? (count / (size.w * size.h)) * 100 : 0;

  return (
    <section className="panel">
      <h2>Receive an image</h2>
      <p className="hint">Place this device near the sender’s speaker. Use the same tone length as the sender.</p>
      <div className="row">
        <Field label="Tone length">
          <select value={symMs} disabled={listening} onChange={(e) => setSymMs(Number(e.target.value))}>
            {SYMBOL_OPTIONS.map((m) => <option key={m} value={m}>{m} ms</option>)}
          </select>
        </Field>
      </div>

      <div className="preview">
        <canvas ref={canvasRef} width="32" height="32" />
      </div>

      <p className="meta" role="status">
        {STATUS_TEXT[status]}
        {size && ` ${count} of ${size.w * size.h} pixels (${size.w}×${size.h}).`}
      </p>
      <div className="bar"><i style={{ width: `${pct}%` }} /></div>
      {error && <p className="error">{error}</p>}

      {listening
        ? <button onClick={() => stopListening()}>Stop listening</button>
        : <button onClick={startListening}>Start listening</button>}
      {url && <a className="btn" href={url} download="received.png">Save PNG</a>}
    </section>
  );
}

function App() {
  const [tab, setTab] = useState('send');
  return (
    <main>
      <header>
        <h1>Sound to pixels</h1>
        <p>Send a grayscale image between two devices as audio, one tone per pixel.</p>
      </header>
      <nav role="tablist">
        <button role="tab" aria-selected={tab === 'send'} onClick={() => setTab('send')}>Send</button>
        <button role="tab" aria-selected={tab === 'receive'} onClick={() => setTab('receive')}>Receive</button>
      </nav>
      {tab === 'send' ? <Sender /> : <Receiver />}
    </main>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<App />);
