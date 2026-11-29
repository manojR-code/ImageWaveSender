/* Acoustic image codec: pure JavaScript logic (no UI).
 *
 * Protocol (one "symbol" = one tone of symMs milliseconds):
 *   [12 x marker tone][width][height][pixel 0][pixel 1] ... row by row
 * Pixel value 0-255 -> frequency F_MIN..F_MAX (linear).
 *
 * Transmit: each tone is synthesised as a truncated Fourier series
 *     s(t) = sum_k a_k * sin(2*pi*k*f*t)
 * Receive: a Hann-windowed FFT gives the spectrum; a harmonic-sum search over
 * the same Fourier-series weights picks the fundamental, which is mapped
 * back to 0-255.
 */
(function (global) {
  'use strict';

  const CFG = {
    F_MIN: 1000,          // Hz for pixel value 0
    F_MAX: 6500,          // Hz for pixel value 255
    F_MARK: 7500,         // Hz, preamble marker (outside the data band)
    PREAMBLE_SYMS: 12,
    WIN: 2048,            // samples analysed per symbol
    NFFT: 8192,           // zero-padded FFT size (finer frequency grid)
    HOP: 256,             // scan step while looking for the preamble
    SERIES: [1, 0.5, 0.25] // Fourier coefficients a_1..a_3
  };
  const TWO_PI = 2 * Math.PI;

  const levelToFreq = (v) => CFG.F_MIN + (v / 255) * (CFG.F_MAX - CFG.F_MIN);
  const freqToLevel = (f) =>
    Math.max(0, Math.min(255, Math.round(((f - CFG.F_MIN) * 255) / (CFG.F_MAX - CFG.F_MIN))));

  /* ---------- Fourier series synthesis ---------- */
  function fourierSample(phase, f, sr, terms) {
    let v = 0, norm = 0;
    for (let k = 1; k <= terms; k++) {
      if (k * f > sr * 0.45) break; // keep harmonics below Nyquist
      v += CFG.SERIES[k - 1] * Math.sin(k * phase);
      norm += CFG.SERIES[k - 1];
    }
    return v / norm;
  }

  function encode(pixels, w, h, sr, symMs, terms) {
    const symLen = Math.round((sr * symMs) / 1000);
    const freqs = [];
    for (let i = 0; i < CFG.PREAMBLE_SYMS; i++) freqs.push(CFG.F_MARK);
    freqs.push(levelToFreq(w), levelToFreq(h));
    for (let i = 0; i < w * h; i++) freqs.push(levelToFreq(pixels[i]));

    const lead = Math.round(sr * 0.4), tail = Math.round(sr * 0.3);
    const out = new Float32Array(lead + freqs.length * symLen + tail);
    let o = lead, phase = 0;
    for (const f of freqs) {
      const dphi = (TWO_PI * f) / sr;
      for (let n = 0; n < symLen; n++) {
        out[o++] = 0.8 * fourierSample(phase, f, sr, terms);
        phase += dphi;
        if (phase >= TWO_PI) phase -= TWO_PI; // continuous phase, no clicks
      }
    }
    const fade = Math.round(sr * 0.02);
    for (let i = 0; i < fade; i++) {
      out[lead + i] *= i / fade;
      out[o - 1 - i] *= i / fade;
    }
    return out;
  }

  /* ---------- FFT (iterative radix-2) ---------- */
  function makeFFT(n) {
    const bits = Math.log2(n);
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      cos[i] = Math.cos((TWO_PI * i) / n);
      sin[i] = Math.sin((TWO_PI * i) / n);
    }
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    return function (re, im) {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const l = j + half;
            const tre = re[l] * cos[k] + im[l] * sin[k];
            const tim = im[l] * cos[k] - re[l] * sin[k];
            re[l] = re[j] - tre; im[l] = im[j] - tim;
            re[j] += tre; im[j] += tim;
          }
        }
      }
    };
  }

  const fft = makeFFT(CFG.NFFT);
  const hann = new Float64Array(CFG.WIN);
  for (let i = 0; i < CFG.WIN; i++) hann[i] = 0.5 - 0.5 * Math.cos((TWO_PI * i) / (CFG.WIN - 1));
  const re = new Float64Array(CFG.NFFT), im = new Float64Array(CFG.NFFT);
  const mag = new Float64Array(CFG.NFFT / 2);

  function spectrum(buf, start) {
    for (let i = 0; i < CFG.WIN; i++) re[i] = buf[start + i] * hann[i];
    re.fill(0, CFG.WIN);
    im.fill(0);
    fft(re, im);
    for (let k = 0; k < mag.length; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    return mag;
  }

  /* Harmonic-sum pitch search using the same Fourier-series weights. */
  function analyse(m, sr) {
    const binHz = sr / CFG.NFFT;
    const lo = Math.floor((CFG.F_MIN - 80) / binHz);
    const hi = Math.ceil((CFG.F_MAX + 80) / binHz);
    let best = lo, bestScore = -1, sum = 0;
    for (let b = lo; b <= hi; b++) {
      sum += m[b];
      let s = m[b];
      for (let k = 2; k <= CFG.SERIES.length; k++) {
        const bk = b * k;
        if (bk < m.length) s += CFG.SERIES[k - 1] * m[bk];
      }
      if (s > bestScore) { bestScore = s; best = b; }
    }
    const a = Math.log(m[best - 1] + 1e-12), c = Math.log(m[best + 1] + 1e-12), p = Math.log(m[best] + 1e-12);
    const den = a - 2 * p + c;
    const delta = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
    const freq = (best + delta) * binHz;

    let mark = 0;
    const mlo = Math.floor((CFG.F_MARK - 60) / binHz), mhi = Math.ceil((CFG.F_MARK + 60) / binHz);
    for (let b = mlo; b <= mhi; b++) if (m[b] > mark) mark = m[b];

    return { freq, level: freqToLevel(freq), peak: m[best], mean: sum / (hi - lo + 1), mark, lo, hi, binHz };
  }

  /* ---------- Streaming decoder ---------- */
  class Decoder {
    constructor(sampleRate, symMs, cb) {
      this.sr = sampleRate;
      this.symLen = (sampleRate * symMs) / 1000;
      this.cb = cb || {};
      this.reset();
    }

    reset() {
      this.buf = new Float32Array(this.sr * 4);
      this.off = 0;      // absolute index of buf[0]
      this.end = 0;      // absolute index after the last sample
      this.scan = 0;     // next preamble-scan window start
      this.markRun = 0;
      this.state = 'listening';
      this.idx = 0;      // symbol index after preamble
      this.w = 0; this.h = 0;
      this.setState('listening');
    }

    setState(s) { this.state = s; if (this.cb.onStatus) this.cb.onStatus(s); }

    feed(chunk) {
      const used = this.end - this.off;
      if (used + chunk.length > this.buf.length) {
        const nb = new Float32Array((used + chunk.length) * 2);
        nb.set(this.buf.subarray(0, used));
        this.buf = nb;
      }
      this.buf.set(chunk, used);
      this.end += chunk.length;
      if (this.state === 'listening') this.findPreamble();
      if (this.state === 'receiving') this.readSymbols();
    }

    findPreamble() {
      while (this.scan + CFG.WIN <= this.end) {
        const a = analyse(spectrum(this.buf, this.scan - this.off), this.sr);
        const markerOn = a.mark > a.peak && a.mark > 6 * a.mean && a.mark > 0.5;
        if (markerOn) {
          this.markRun++;
        } else {
          if (this.markRun >= 40) {
            // first window dominated by data = window centre sits on the marker/data boundary
            this.t0 = this.scan + CFG.WIN / 2;
            this.idx = 0;
            this.setState('receiving');
            this.scan += CFG.HOP;
            return;
          }
          this.markRun = 0;
        }
        this.scan += CFG.HOP;
      }
      const drop = this.scan - this.off;
      if (drop > this.sr * 2) { // discard old audio while idle
        this.buf.copyWithin(0, drop, this.end - this.off);
        this.off += drop;
      }
    }

    readSymbols() {
      for (;;) {
        const centre = this.t0 + (this.idx + 0.5) * this.symLen;
        const start = Math.round(centre - CFG.WIN / 2);
        if (start + CFG.WIN > this.end) return;
        const a = analyse(spectrum(this.buf, start - this.off), this.sr);
        const v = a.level;

        if (this.cb.onSymbol) { // debug view: what the receiver measured for this tone
          this.cb.onSymbol({
            idx: this.idx, freq: a.freq, level: a.level, peak: a.peak, mean: a.mean,
            lo: a.lo, hi: a.hi, binHz: a.binHz, spec: Float32Array.from(mag.subarray(a.lo, a.hi + 1))
          });
        }

        if (this.idx === 0) this.w = v;
        else if (this.idx === 1) {
          this.h = v;
          if (this.w < 1 || this.h < 1) { this.reset(); return; }
          if (this.cb.onHeader) this.cb.onHeader(this.w, this.h);
        } else {
          const p = this.idx - 2;
          if (this.cb.onPixel) this.cb.onPixel(p % this.w, Math.floor(p / this.w), v, p + 1, this.w * this.h, a.freq);
          if (p + 1 >= this.w * this.h) {
            this.setState('done');
            if (this.cb.onDone) this.cb.onDone();
            return;
          }
        }
        this.idx++;
      }
    }
  }

  /* ---------- Image helpers ---------- */
  function imageToGray(img, w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const px = new Uint8ClampedArray(w * h);
    for (let i = 0; i < w * h; i++) {
      px[i] = Math.round(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]); // 0-255 intensity
    }
    return px;
  }

  function drawGray(canvas, px, w, h) {
    canvas.width = w; canvas.height = h;
    const g = canvas.getContext('2d');
    const id = g.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = px[i];
      id.data[i * 4 + 3] = 255;
    }
    g.putImageData(id, 0, 0);
  }

  global.AcousticCodec = { CFG, levelToFreq, freqToLevel, encode, Decoder, imageToGray, drawGray };
})(window);