// dsp.js — معالجة الصوت (بدون مكتبات خارجية)
// كل الدوال تعمل على Float32Array أحادي القناة (mono)
(function (root) {
  'use strict';

  // ---------- FFT (radix-2, in-place) ----------
  function makeFFT(n) {
    const levels = Math.log2(n) | 0;
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0, v = i;
      for (let j = 0; j < levels; j++) { r = (r << 1) | (v & 1); v >>= 1; }
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
    return function fft(re, im, inverse) {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      const s = inverse ? 1 : -1;
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = 0, k = 0; j < half; j++, k += step) {
            const a = i + j, b = a + half;
            const tr = re[b] * cos[k] - s * im[b] * sin[k];
            const ti = re[b] * s * sin[k] + im[b] * cos[k];
            re[b] = re[a] - tr; im[b] = im[a] - ti;
            re[a] += tr; im[a] += ti;
          }
        }
      }
      if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
    };
  }

  function hann(n) {
    const w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    return w;
  }

  // ---------- إزالة الضجة (Spectral subtraction) ----------
  // amount: 0..1
  function denoise(x, sr, amount) {
    if (!amount || amount <= 0) return x;
    const N = sr > 32000 ? 2048 : 1024, H = N / 4;
    const w = hann(N), fft = makeFFT(N), bins = N / 2 + 1;
    const pad = N;
    const len = x.length;
    const src = new Float32Array(len + 2 * pad); src.set(x, pad);
    const frames = Math.floor((src.length - N) / H) + 1;

    // 1) طاقة كل إطار لاختيار الإطارات الأهدأ كبصمة ضجة
    const energy = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      let e = 0; const o = f * H;
      for (let i = 0; i < N; i += 4) { const v = src[o + i]; e += v * v; }
      energy[f] = e;
    }
    const sorted = Array.from(energy).filter(e => e > 1e-12).sort((a, b) => a - b);
    if (!sorted.length) return x;
    const cut = sorted[Math.max(0, Math.floor(sorted.length * 0.1) - 1)];

    // 2) متوسط طيف الضجة
    const noise = new Float64Array(bins);
    const re = new Float64Array(N), im = new Float64Array(N);
    let cnt = 0;
    for (let f = 0; f < frames; f++) {
      if (energy[f] > cut || energy[f] <= 1e-12) continue;
      const o = f * H;
      for (let i = 0; i < N; i++) { re[i] = src[o + i] * w[i]; im[i] = 0; }
      fft(re, im, false);
      for (let k = 0; k < bins; k++) noise[k] += Math.hypot(re[k], im[k]);
      cnt++;
    }
    if (!cnt) return x;
    for (let k = 0; k < bins; k++) noise[k] /= cnt;

    // 3) المعالجة
    const over = 1 + amount * 2.0;                     // over-subtraction
    const floor = Math.pow(10, -(6 + amount * 20) / 20); // أقل كسب مسموح
    const out = new Float64Array(src.length);
    const prevG = new Float64Array(bins).fill(1);
    const g = new Float64Array(bins), gs = new Float64Array(bins);
    for (let f = 0; f < frames; f++) {
      const o = f * H;
      for (let i = 0; i < N; i++) { re[i] = src[o + i] * w[i]; im[i] = 0; }
      fft(re, im, false);
      for (let k = 0; k < bins; k++) {
        const m = Math.hypot(re[k], im[k]) + 1e-12;
        g[k] = Math.max(floor, 1 - over * noise[k] / m);
      }
      for (let k = 0; k < bins; k++) { // تنعيم ترددي + زمني لتقليل "الضجة الموسيقية"
        const a = g[Math.max(0, k - 1)], b = g[k], c = g[Math.min(bins - 1, k + 1)];
        let v = (a + 2 * b + c) / 4;
        v = v > prevG[k] ? 0.6 * v + 0.4 * prevG[k] : 0.4 * v + 0.6 * prevG[k];
        gs[k] = v; prevG[k] = v;
      }
      for (let k = 0; k < bins; k++) { re[k] *= gs[k]; im[k] *= gs[k]; }
      for (let k = 1; k < N / 2; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
      fft(re, im, true);
      for (let i = 0; i < N; i++) out[o + i] += re[i] * w[i];
    }
    const norm = 1 / 1.5; // مجموع hann² عند تداخل 75%
    const y = new Float32Array(len);
    for (let i = 0; i < len; i++) y[i] = out[pad + i] * norm;
    return y;
  }

  // ---------- بوابة الضجة (Noise gate / expander) ----------
  function gate(x, sr, threshDb, rangeDb) {
    if (threshDb == null || threshDb <= -79) return x;
    rangeDb = rangeDb == null ? -25 : rangeDb;
    const thr = Math.pow(10, threshDb / 20), floor = Math.pow(10, rangeDb / 20);
    const envC = Math.exp(-1 / (0.010 * sr));
    const atk = Math.exp(-1 / (0.002 * sr)), rel = Math.exp(-1 / (0.120 * sr));
    const holdN = Math.round(0.08 * sr);
    const y = new Float32Array(x.length);
    let ms = 0, gcur = floor, hold = 0;
    for (let i = 0; i < x.length; i++) {
      ms = envC * ms + (1 - envC) * x[i] * x[i];
      const env = Math.sqrt(ms);
      let target;
      if (env > thr) { target = 1; hold = holdN; }
      else if (hold > 0) { target = 1; hold--; }
      else target = floor;
      gcur = target > gcur ? atk * gcur + (1 - atk) * target : rel * gcur + (1 - rel) * target;
      y[i] = x[i] * gcur;
    }
    return y;
  }

  // ---------- فلاتر Biquad (RBJ) ----------
  function biquadCoefs(type, f0, sr, Q, gainDb) {
    const A = Math.pow(10, (gainDb || 0) / 40), w0 = 2 * Math.PI * f0 / sr;
    const cs = Math.cos(w0), sn = Math.sin(w0), alpha = sn / (2 * Q);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'highpass') {
      b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = (1 + cs) / 2; a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
    } else if (type === 'highshelf') {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cs + s); b1 = -2 * A * ((A - 1) + (A + 1) * cs); b2 = A * ((A + 1) + (A - 1) * cs - s);
      a0 = (A + 1) - (A - 1) * cs + s; a1 = 2 * ((A - 1) - (A + 1) * cs); a2 = (A + 1) - (A - 1) * cs - s;
    } else if (type === 'lowpass') {
      b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = (1 - cs) / 2; a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
    } else if (type === 'peaking') {
      b0 = 1 + alpha * A; b1 = -2 * cs; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cs; a2 = 1 - alpha / A;
    } else throw new Error('type');
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }
  function biquad(x, c) {
    const [b0, b1, b2, a1, a2] = c; const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i], o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = o; y[i] = o;
    }
    return y;
  }

  // ---------- مزيل الصفير (De-esser ديناميكي) ----------
  function deess(x, sr, amount, freq) {
    if (!amount || amount <= 0) return x;
    const hi = biquad(x, biquadCoefs('highpass', Math.min(freq || 5000, sr / 2 - 500), sr, 0.707));
    const a = Math.exp(-1 / (0.001 * sr)), r = Math.exp(-1 / (0.060 * sr));
    const sm = Math.exp(-1 / (0.003 * sr));
    const k = 0.45 - amount * 0.25;        // كلما زادت الكمية كان التدخل أبكر
    const minG = 1 - amount * 0.85;
    let eh = 0, ef = 0, g = 1;
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const h = Math.abs(hi[i]), f = Math.abs(x[i]);
      eh = h > eh ? a * eh + (1 - a) * h : r * eh + (1 - r) * h;
      ef = f > ef ? a * ef + (1 - a) * f : r * ef + (1 - r) * f;
      let tg = 1;
      if (eh > k * ef && eh > 1e-5) tg = Math.max(minG, (k * ef) / eh);
      g = sm * g + (1 - sm) * tg;
      const lo = x[i] - hi[i];
      y[i] = lo + hi[i] * g;
    }
    return y;
  }

  // ---------- تغيير طبقة الصوت (WSOLA + إعادة تحجيم) ----------
  function wsola(x, stretch, sr) {
    const N = sr > 32000 ? 2048 : 1024, Hs = N / 2, Ha = Hs / stretch;
    const delta = Math.round(N / 4), L = Hs;
    const w = hann(N);
    const outLen = Math.ceil(x.length * stretch);
    const out = new Float32Array(outLen + N);
    const xin = new Float32Array(x.length + 2 * N + 2 * delta); xin.set(x, N + delta);
    const off = N + delta;
    let prev = 0;
    for (let k = 0; ; k++) {
      const outPos = k * Hs;
      if (outPos >= outLen) break;
      const nominal = Math.round(k * Ha);
      let best = nominal;
      if (k > 0) {
        const nat = prev + Hs;
        let bestC = -Infinity;
        for (let d = -delta; d <= delta; d += 2) {
          const cand = nominal + d;
          let c = 0;
          for (let i = 0; i < L; i += 4) c += xin[off + cand + i] * xin[off + nat + i];
          if (c > bestC) { bestC = c; best = cand; }
        }
      }
      for (let i = 0; i < N; i++) out[outPos + i] += xin[off + best + i] * w[i];
      prev = best;
      if (best > x.length) break;
    }
    return out.subarray(0, outLen);
  }
  function resample(x, ratio) { // ratio>1 => أقصر
    const n = Math.floor(x.length / ratio), y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * ratio, j = p | 0, f = p - j;
      y[i] = x[j] * (1 - f) + (x[j + 1] || 0) * f;
    }
    return y;
  }
  function pitchShift(x, sr, semitones) {
    if (!semitones) return x;
    const r = Math.pow(2, semitones / 12);
    const st = wsola(x, r, sr);
    const y = resample(st, r);
    const out = new Float32Array(x.length);
    out.set(y.subarray(0, Math.min(y.length, x.length)));
    return out;
  }



  // ---------- تغيير الشخصية: الرنين (Formants) + روبوت/همس عبر STFT ----------
  // factor > 1 = رنين أعلى (أصغر حجماً: امرأة/طفل)، < 1 = أكبر حجماً
  function spectralVoice(x, sr, factor, fx) {
    const robot = fx === 'robot', whisper = fx === 'whisper';
    if (Math.abs(factor - 1) < 0.005 && !robot && !whisper) return x;
    const N = sr > 32000 ? 2048 : 1024, H = N / 4, bins = N / 2 + 1;
    const w = hann(N), fft = makeFFT(N);
    const L = Math.max(12, Math.round(sr * 0.0011)); // حد الـ cepstrum: أقل من دور أعلى طبقة صوت
    const pad = N, src = new Float32Array(x.length + 2 * pad); src.set(x, pad);
    const frames = Math.floor((src.length - N) / H) + 1;
    const out = new Float64Array(src.length);
    const re = new Float64Array(N), im = new Float64Array(N), cr = new Float64Array(N), ci = new Float64Array(N);
    const mag = new Float64Array(bins), env = new Float64Array(bins);
    let seed = 987654; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let f = 0; f < frames; f++) {
      const o = f * H;
      for (let i = 0; i < N; i++) { re[i] = src[o + i] * w[i]; im[i] = 0; }
      fft(re, im, false);
      for (let k = 0; k < bins; k++) mag[k] = Math.hypot(re[k], im[k]);
      let gain = null;
      if (Math.abs(factor - 1) >= 0.005) {
        // غلاف الطيف بالـ cepstrum
        for (let k = 0; k < bins; k++) { cr[k] = Math.log(mag[k] + 1e-9); ci[k] = 0; }
        for (let k = 1; k < N / 2; k++) { cr[N - k] = cr[k]; ci[N - k] = 0; }
        fft(cr, ci, true);
        for (let i = L; i <= N - L; i++) { cr[i] = 0; ci[i] = 0; }
        for (let i = 0; i < N; i++) ci[i] = 0;
        fft(cr, ci, false);
        for (let k = 0; k < bins; k++) env[k] = cr[k];
        gain = new Float64Array(bins);
        for (let k = 0; k < bins; k++) {
          const p = k / factor, j = Math.floor(p), t = p - j;
          const e = j + 1 < bins ? env[j] * (1 - t) + env[j + 1] * t : env[bins - 1] - 3 * (p - bins + 1) / bins;
          gain[k] = Math.max(0.03, Math.min(30, Math.exp(e - env[k])));
        }
      }
      for (let k = 0; k < bins; k++) {
        const g = gain ? gain[k] : 1;
        if (robot) { re[k] = mag[k] * g; im[k] = 0; }
        else if (whisper) { const ph = rnd() * 2 * Math.PI, m = mag[k] * g; re[k] = m * Math.cos(ph); im[k] = m * Math.sin(ph); }
        else { re[k] *= g; im[k] *= g; }
      }
      for (let k = 1; k < N / 2; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
      im[0] = 0; im[N / 2] = 0;
      fft(re, im, true);
      for (let i = 0; i < N; i++) out[o + i] += re[i] * w[i];
    }
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = out[pad + i] / 1.5;
    return y;
  }
  // تغيير الطبقة مع الحفاظ على الرنين (طبيعي) + تحكم مستقل بالرنين
  function voiceTransform(x, sr, semis, formantPct, fx) {
    const r = Math.pow(2, (semis || 0) / 12);
    let y = semis ? pitchShift(x, sr, semis) : x;
    const f = (1 + (formantPct || 0) / 100) / r;  // تعويض انزياح الرنين الناتج عن الطبقة
    const z = spectralVoice(y, sr, f, fx);
    if (fx === 'robot' || fx === 'whisper') { // الحفاظ على نفس الارتفاع
      const g = Math.pow(10, (lufs(x, sr) - lufs(z, sr)) / 20);
      if (isFinite(g)) for (let i = 0; i < z.length; i++) z[i] *= g;
    }
    return z;
  }
  // رعشة (كبر بالعمر): تذبذب خفيف بالطبقة والارتفاع
  function tremble(x, sr, amount) {
    if (!amount) return x;
    const a = amount / 100, depth = a * 0.0011 * sr, base = depth + 2, rate = 5.5;
    const y = new Float32Array(x.length);
    for (let n = 0; n < x.length; n++) {
      const ph = 2 * Math.PI * rate * n / sr + 0.6 * Math.sin(2 * Math.PI * 0.37 * n / sr);
      const d = base + depth * Math.sin(ph), p = n - d, j = Math.floor(p), t = p - j;
      const v = j >= 0 && j + 1 < x.length ? x[j] * (1 - t) + x[j + 1] * t : 0;
      y[n] = v * (1 - 0.07 * a * (1 + Math.sin(ph + 1)));
    }
    return y;
  }
  // مؤثرات خاصة
  function drive(y, amt) {
    let p = 0; for (let i = 0; i < y.length; i++) p = Math.max(p, Math.abs(y[i]));
    if (!p) return y;
    const tk = Math.tanh(amt);
    for (let i = 0; i < y.length; i++) y[i] = Math.tanh(amt * y[i] / p) / tk * p;
    return y;
  }
  function vibratoDelay(x, sr, ms, depthMs, rate) {
    const y = new Float32Array(x.length), base = ms / 1000 * sr, dep = depthMs / 1000 * sr;
    for (let n = 0; n < x.length; n++) {
      const p = n - (base + dep * Math.sin(2 * Math.PI * rate * n / sr)), j = Math.floor(p), t = p - j;
      y[n] = j >= 0 && j + 1 < x.length ? x[j] * (1 - t) + x[j + 1] * t : 0;
    }
    return y;
  }
  function applyFx(x, sr, fx) {
    const B = (y, t, f, q, g) => biquad(y, biquadCoefs(t, Math.min(f, sr / 2 - 100), sr, q || 0.707, g));
    let y;
    switch (fx) {
      case 'phone':
        y = B(B(B(B(x, 'highpass', 320), 'highpass', 320), 'lowpass', 3400), 'lowpass', 3400);
        y = B(y, 'peaking', 1800, 1, 4); return drive(y, 2.2);
      case 'megaphone':
        y = B(B(B(B(x, 'highpass', 650), 'highpass', 650), 'lowpass', 4500), 'lowpass', 4500);
        y = B(y, 'peaking', 2200, 1.2, 9); return drive(y, 5);
      case 'radio':
        y = B(B(B(x, 'highpass', 450), 'lowpass', 2900), 'lowpass', 2900);
        y = B(y, 'peaking', 1400, 0.8, 5); y = drive(y, 3);
        { let s = 4242; for (let i = 0; i < y.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; y[i] += (s / 0x7fffffff - 0.5) * 0.004; } }
        return y;
      case 'underwater':
        y = B(B(x, 'lowpass', 550, 0.9), 'lowpass', 550, 0.9);
        y = vibratoDelay(y, sr, 6, 2.5, 0.8);
        return y.map((v, i) => v * 0.8 + x[i] * 0.0);
      case 'echo': {
        const D = Math.round(0.28 * sr), d = new Float32Array(x.length); y = new Float32Array(x.length);
        for (let i = 0; i < x.length; i++) { d[i] = (i >= D ? x[i - D] + 0.38 * d[i - D] : 0); y[i] = x[i] + 0.42 * d[i]; }
        return y;
      }
      default: return x;
    }
  }

  // ---------- أدوات القص والتحرير ----------
  function timeStretch(x, sr, factor) { // factor = نسبة الطول الجديد (أقل من 1 = أسرع)
    if (!factor || Math.abs(factor - 1) < 1e-3) return x;
    return wsola(x, factor, sr).slice();
  }
  function fadeEdges(y, sr, ms) {
    const n = Math.min(Math.round((ms || 5) / 1000 * sr), y.length >> 1);
    for (let i = 0; i < n; i++) { const g = i / n; y[i] *= g; y[y.length - 1 - i] *= g; }
    return y;
  }
  // يحذف [a,b) مع تداخل ناعم (equal-power) لمنع الطقة
  function cutRange(x, sr, a, b) {
    a = Math.max(0, Math.min(x.length, a | 0)); b = Math.max(a, Math.min(x.length, b | 0));
    if (b <= a) return x;
    if (a === 0) return fadeEdges(x.slice(b), sr, 5);
    if (b >= x.length) return fadeEdges(x.slice(0, a), sr, 5);
    const F = Math.min(Math.round(0.012 * sr), a, x.length - b);
    const y = new Float32Array(a + (x.length - b) - F);
    y.set(x.subarray(0, a - F), 0);
    for (let i = 0; i < F; i++) {
      const t = (i + 0.5) / F;
      y[a - F + i] = x[a - F + i] * Math.cos(t * Math.PI / 2) + x[b + i] * Math.sin(t * Math.PI / 2);
    }
    y.set(x.subarray(b + F), a);
    return y;
  }
  function keepRange(x, sr, a, b) {
    a = Math.max(0, a | 0); b = Math.min(x.length, b | 0);
    return fadeEdges(x.slice(a, Math.max(a + 1, b)), sr, 5);
  }
  // كشف الكلام: إطارات 20ms، كل إطار أعلى من (مستوى الكلام - relDb) يعتبر كلام
  function speechFrames(x, sr, relDb) {
    const fr = Math.round(0.02 * sr), nf = Math.ceil(x.length / fr), rms = new Float32Array(nf);
    for (let f = 0; f < nf; f++) {
      let e = 0; const s = f * fr, z = Math.min(x.length, s + fr);
      for (let i = s; i < z; i++) e += x[i] * x[i];
      rms[f] = Math.sqrt(e / Math.max(1, z - s));
    }
    const sorted = Array.from(rms).sort((p, q) => p - q);
    const ref = sorted[Math.floor(sorted.length * 0.95)] || 0;
    const floor = sorted[Math.floor(sorted.length * 0.10)] || 0;
    // عتبة متكيفة: أعلى من أرضية الضجة بـ 8dB، وما بتنزل أكتر من relDb تحت الكلام
    const thr = Math.max(ref * Math.pow(10, -(relDb || 30) / 20), floor * Math.pow(10, 8 / 20));
    const sp = new Uint8Array(nf);
    for (let f = 0; f < nf; f++) sp[f] = rms[f] > thr ? 1 : 0;
    // تجاهل نبضات قصيرة جداً (طقطقة) أقل من 60ms
    for (let f = 0; f < nf;) {
      if (!sp[f]) { f++; continue; }
      let e = f; while (e < nf && sp[e]) e++;
      if (e - f < 3) for (let k = f; k < e; k++) sp[k] = 0;
      f = e;
    }
    return { sp, fr };
  }
  function trimSilence(x, sr, padSec) {
    const { sp, fr } = speechFrames(x, sr, 30);
    let f0 = sp.indexOf(1), f1 = sp.lastIndexOf(1);
    if (f0 < 0) return x;
    const pad = Math.round((padSec == null ? 0.25 : padSec) * sr);
    return keepRange(x, sr, Math.max(0, f0 * fr - pad), Math.min(x.length, (f1 + 1) * fr + pad));
  }
  // يقصّر كل سكتة أطول من maxSec إلى maxSec
  function shortenPauses(x, sr, maxSec) {
    const { sp, fr } = speechFrames(x, sr, 30);
    const maxF = Math.max(1, Math.round(maxSec * sr / fr));
    const first = sp.indexOf(1), last = sp.lastIndexOf(1);
    if (first < 0) return { y: x, removed: 0 };
    const runs = [];
    for (let f = first; f <= last;) {
      if (sp[f]) { f++; continue; }
      let e = f; while (e <= last && !sp[e]) e++;
      if (e - f > maxF) runs.push([f, e]);
      f = e;
    }
    let y = x, removed = 0;
    for (let r = runs.length - 1; r >= 0; r--) {
      const [f, e] = runs[r], keep = maxF * fr;
      const a = f * fr + (keep >> 1), b = e * fr - (keep >> 1);
      if (b - a > fr) { removed += b - a; y = cutRange(y, sr, a, b); }
    }
    return { y, removed: removed / sr, count: runs.length };
  }

  // ---------- قياس الارتفاع LUFS (ITU-R BS.1770) — قناة أو أكثر ----------
  function lufsCh(chs, sr) {
    const ks = chs.map(x => biquad(biquad(x, biquadCoefs('highshelf', 1681.974, sr, 0.7072, 3.99984)), biquadCoefs('highpass', 38.1355, sr, 0.5003)));
    const len = ks[0].length, block = Math.round(0.4 * sr), step = Math.round(0.1 * sr);
    const L = m => -0.691 + 10 * Math.log10(m + 1e-20);
    const ms = [];
    for (let s = 0; s + block <= len; s += step) {
      let e = 0; for (const k of ks) for (let i = s; i < s + block; i++) e += k[i] * k[i];
      ms.push(e / block);
    }
    if (!ms.length) { let e = 0; for (const k of ks) for (let i = 0; i < len; i++) e += k[i] * k[i]; return L(e / Math.max(1, len)); }
    const g1 = ms.filter(m => L(m) > -70);
    if (!g1.length) return -70;
    const rel = L(g1.reduce((a, b) => a + b, 0) / g1.length) - 10;
    const g2 = g1.filter(m => L(m) > rel);
    return L(g2.reduce((a, b) => a + b, 0) / g2.length);
  }
  function lufs(x, sr) { return lufsCh([x], sr); }
  function peakDb(x) { let p = 0; for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > p) p = v; } return 20 * Math.log10(p + 1e-20); }

  // ---------- محدد (Look-ahead limiter) — مربوط بين القنوات ----------
  function limitCh(chs, sr, ceilDb) {
    const ceil = Math.pow(10, ceilDb / 20), L = Math.max(1, Math.round(0.005 * sr)), n = chs[0].length;
    const r = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let a = 0; for (const c of chs) { const v = Math.abs(c[i]); if (v > a) a = v; }
      r[i] = a > ceil ? ceil / a : 1;
    }
    const m = new Float32Array(n), dq = new Int32Array(n + L + 1); let h = 0, t = 0;
    for (let i = n - 1; i >= 0; i--) {
      while (t > h && r[dq[t - 1]] >= r[i]) t--;
      dq[t++] = i;
      while (dq[h] > i + L) h++;
      m[i] = r[dq[h]];
    }
    const rel = Math.exp(-1 / (0.08 * sr));
    let g = 1;
    for (let i = 0; i < n; i++) { g = m[i] < g ? m[i] : rel * g + (1 - rel) * m[i]; if (g > m[i]) g = m[i]; m[i] = g; }
    const outs = chs.map(() => new Float32Array(n));
    const buf = new Float32Array(L + 1).fill(1); let bi = 0, sum = L + 1;
    for (let i = 0; i < n; i++) {
      sum += m[i] - buf[bi]; buf[bi] = m[i]; bi = (bi + 1) % (L + 1);
      const gg = sum / (L + 1);
      for (let c = 0; c < chs.length; c++) outs[c][i] = chs[c][i] * gg;
    }
    return outs;
  }
  function limit(x, sr, ceilDb) { return limitCh([x], sr, ceilDb)[0]; }

  // ---------- منحنى خفض الموسيقى وقت الكلام (Ducking) ----------
  // يرجع كسب لكل عيّنة على طول total، والصوت يبدأ عند start
  function duckCurve(voice, sr, total, start, duckDb) {
    const g = new Float32Array(total).fill(1);
    if (!voice || !duckDb) return g;
    const fr = Math.round(0.01 * sr), nf = Math.ceil(voice.length / fr);
    const rms = new Float32Array(nf);
    for (let f = 0; f < nf; f++) {
      let e = 0, c = 0; for (let i = f * fr; i < Math.min(voice.length, (f + 1) * fr); i++) { e += voice[i] * voice[i]; c++; }
      rms[f] = Math.sqrt(e / Math.max(1, c));
    }
    const sorted = Array.from(rms).sort((a, b) => a - b);
    const ref = sorted[Math.floor(sorted.length * 0.95)] || 0;
    const thr = ref * Math.pow(10, -26 / 20);
    const low = Math.pow(10, -Math.abs(duckDb) / 20);
    const hold = 35, aC = Math.exp(-1 / 25), rC = Math.exp(-1 / 80); // إطارات 10ms
    const gf = new Float32Array(nf + 1); let h = 0, cur = 1;
    for (let f = 0; f < nf; f++) {
      if (rms[f] > thr) h = hold; else if (h > 0) h--;
      const tgt = h > 0 ? low : 1;
      cur = tgt < cur ? aC * cur + (1 - aC) * tgt : rC * cur + (1 - rC) * tgt;
      gf[f] = cur;
    }
    gf[nf] = 1;
    // تبدأ النزلة قبل الكلام بقليل (look-ahead 150ms)
    const la = Math.round(0.15 * sr);
    for (let i = 0; i < total; i++) {
      const vi = i - start + la;
      if (vi < 0 || vi >= voice.length + fr) continue;
      const p = vi / fr, f = Math.min(nf - 1, p | 0), t = p - f;
      g[i] = gf[f] * (1 - t) + gf[f + 1] * t;
    }
    return g;
  }

  // ---------- صدى (Impulse response) ----------
  function makeImpulse(sr, seconds) {
    const n = Math.max(1, Math.round(sr * seconds)), ir = new Float32Array(n);
    const pre = Math.round(0.012 * sr);
    let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
    let lp = 0;
    for (let i = pre; i < n; i++) {
      const t = (i - pre) / (n - pre);
      lp = 0.7 * lp + 0.3 * rnd();           // تنعيم بسيط لصدى أدفأ
      ir[i] = lp * Math.pow(1 - t, 2.2) * Math.exp(-3 * t);
    }
    let e = 0; for (let i = 0; i < n; i++) e += ir[i] * ir[i];
    const s = 1 / Math.sqrt(e + 1e-12) * 0.35;
    for (let i = 0; i < n; i++) ir[i] *= s;
    return ir;
  }

  // ---------- ترميز WAV ----------
  function encodeWav(channels, sr) {
    const nc = channels.length, n = channels[0].length, bytes = 44 + n * nc * 2;
    const b = new ArrayBuffer(bytes), v = new DataView(b);
    const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, 'RIFF'); v.setUint32(4, bytes - 8, true); ws(8, 'WAVE'); ws(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nc, true); v.setUint32(24, sr, true);
    v.setUint32(28, sr * nc * 2, true); v.setUint16(32, nc * 2, true); v.setUint16(34, 16, true);
    ws(36, 'data'); v.setUint32(40, n * nc * 2, true);
    let o = 44;
    for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2;
    }
    return new Blob([b], { type: 'audio/wav' });
  }
  function toInt16(x) { const y = new Int16Array(x.length); for (let i = 0; i < x.length; i++) { const s = Math.max(-1, Math.min(1, x[i])); y[i] = s < 0 ? s * 0x8000 : s * 0x7fff; } return y; }

  const DSP = { voiceTransform, tremble, applyFx, denoise, gate, deess, pitchShift, timeStretch, cutRange, keepRange, trimSilence, shortenPauses, lufs, lufsCh, peakDb, limit, limitCh, duckCurve, makeImpulse, encodeWav, toInt16, biquad, biquadCoefs };
  if (typeof module !== 'undefined' && module.exports) module.exports = DSP; else root.DSP = DSP;
})(typeof self !== 'undefined' ? self : this);
