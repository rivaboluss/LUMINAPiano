export const SALAMANDER_NOTES = [
  ['A0', 21],
  ['C1', 24],
  ['Ds1', 27],
  ['Fs1', 30],
  ['A1', 33],
  ['C2', 36],
  ['Ds2', 39],
  ['Fs2', 42],
  ['A2', 45],
  ['C3', 48],
  ['Ds3', 51],
  ['Fs3', 54],
  ['A3', 57],
  ['C4', 60],
  ['Ds4', 63],
  ['Fs4', 66],
  ['A4', 69],
  ['C5', 72],
  ['Ds5', 75],
  ['Fs5', 78],
  ['A5', 81],
  ['C6', 84],
  ['Ds6', 87],
  ['Fs6', 90],
  ['A6', 93],
  ['C7', 96],
  ['Ds7', 99],
  ['Fs7', 102],
  ['A7', 105],
  ['C8', 108]
];

let library = null;
let loading = null;

function sampleUrl(name) {
  const base = import.meta.env.BASE_URL || '/';
  return `${base}samples/salamander/${name}.ogg`;
}

function damperTime(midi) {
  if (midi < 40) return 0.42;
  if (midi < 58) return 0.28;
  if (midi < 78) return 0.16;
  return 0.09;
}

function nearest(midi) {
  let bestMidi = 21;
  let bestDist = 128;
  for (const record of library.values()) {
    const dist = Math.abs(midi - record.midi);
    if (dist < bestDist) {
      bestDist = dist;
      bestMidi = record.midi;
    }
  }
  return library.get(bestMidi);
}

async function decodeLibrary(ctx) {
  const records = new Map();
  await Promise.all(SALAMANDER_NOTES.map(async ([name, midi]) => {
    const response = await fetch(sampleUrl(name));
    if (!response.ok) throw new Error(`无法加载钢琴采样 ${name}`);
    const audio = await ctx.decodeAudioData(await response.arrayBuffer());
    records.set(midi, { midi, buffer: audio });
  }));
  return records;
}

function loadLibrary(ctx) {
  if (library) return Promise.resolve(library);
  if (!loading) {
    loading = decodeLibrary(ctx).then((records) => {
      library = records;
      return records;
    }).catch((error) => {
      loading = null;
      throw error;
    });
  }
  return loading;
}

function makeHall(ctx) {
  const rate = ctx.sampleRate;
  const seconds = 2.05;
  const length = Math.floor(rate * seconds);
  const impulse = ctx.createBuffer(2, length, rate);
  const taps = [0.012, 0.019, 0.029, 0.041, 0.057, 0.078];
  for (let channel = 0; channel < 2; channel++) {
    const data = impulse.getChannelData(channel);
    let low = 0;
    const tone = 0.04 + channel * 0.01;
    for (let i = 0; i < length; i++) {
      const t = i / rate;
      const white = Math.random() * 2 - 1;
      low += tone * (white - low);
      data[i] = low * Math.exp(-1.85 * t);
    }
    let peak = 0.0001;
    for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(data[i]));
    const scale = 0.42 / peak;
    for (let i = 0; i < length; i++) data[i] *= scale;
    taps.forEach((tap, index) => {
      const center = Math.floor((tap + channel * 0.0016) * rate);
      const amp = (index % 2 ? 0.34 : -0.28) * Math.pow(0.78, index);
      const width = 8;
      for (let k = -width; k <= width; k++) {
        const at = center + k;
        if (at < 0 || at >= length) continue;
        const window = 0.5 + 0.5 * Math.cos((k / width) * Math.PI);
        data[at] += amp * window;
      }
    });
  }
  return impulse;
}

export function createSynth(ctx) {
  const input = ctx.createGain();
  const dry = ctx.createGain();
  const predelay = ctx.createDelay(0.08);
  const convolver = ctx.createConvolver();
  const wetHighpass = ctx.createBiquadFilter();
  const wetLowpass = ctx.createBiquadFilter();
  const wet = ctx.createGain();
  const compressor = ctx.createDynamicsCompressor();
  const master = ctx.createGain();

  dry.gain.value = 0.94;
  predelay.delayTime.value = 0.021;
  convolver.buffer = makeHall(ctx);
  wetHighpass.type = 'highpass';
  wetHighpass.frequency.value = 180;
  wetLowpass.type = 'lowpass';
  wetLowpass.frequency.value = 5200;
  wet.gain.value = 0.3;
  compressor.threshold.value = -16;
  compressor.knee.value = 10;
  compressor.ratio.value = 2.2;
  compressor.attack.value = 0.008;
  compressor.release.value = 0.22;
  master.gain.value = 0.86;

  input.connect(dry);
  input.connect(predelay);
  predelay.connect(convolver);
  convolver.connect(wetHighpass);
  wetHighpass.connect(wetLowpass);
  wetLowpass.connect(wet);
  dry.connect(compressor);
  wet.connect(compressor);
  compressor.connect(master);
  master.connect(ctx.destination);

  const live = new Map();
  const scheduled = new Set();
  const pendingLive = new Map();

  function releaseVoice(voice) {
    if (!voice || voice.dead) return;
    voice.dead = true;
    const time = ctx.currentTime;
    const param = voice.gain.gain;
    param.cancelScheduledValues(time);
    if (voice.when > time + 0.004) {
      param.setValueAtTime(0.0001, time);
      voice.stopAt = voice.when;
    } else {
      const current = Math.max(0.0001, param.value || voice.level || 0.0001);
      param.setValueAtTime(current, time);
      param.exponentialRampToValueAtTime(0.0001, time + voice.damper);
      voice.stopAt = time + voice.damper + 0.04;
    }
    if (!voice.stopCalled) {
      voice.stopCalled = true;
      try { voice.source.stop(voice.stopAt); } catch { /* already stopped */ }
    }
    if (live.get(voice.midi) === voice) live.delete(voice.midi);
    scheduled.delete(voice);
  }

  function spawn(midi, velocity, when, duration, gainScale) {
    if (!library) return null;
    const amount = Math.max(0.04, Math.min(1, (velocity / 127) * gainScale));
    const record = nearest(midi);
    const level = Math.max(0.0002, 0.42 * Math.pow(amount, 1.2));
    const startAt = Math.max(when, ctx.currentTime);
    const releaseAt = startAt + Math.max(0.05, duration);
    const damper = damperTime(midi);
    const source = ctx.createBufferSource();
    source.buffer = record.buffer;
    source.playbackRate.setValueAtTime(2 ** ((midi - record.midi) / 12), startAt);
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.Q.value = 0.7;
    tone.frequency.setValueAtTime(Math.min(19000, 5200 + Math.pow(amount, 0.85) * 13800), startAt);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(level, startAt);
    gain.gain.setValueAtTime(level, Math.max(releaseAt, startAt + 0.02));
    gain.gain.exponentialRampToValueAtTime(0.0001, releaseAt + damper);
    source.connect(tone);
    tone.connect(gain);
    gain.connect(input);
    const stopAt = releaseAt + damper + 0.03;
    source.start(startAt);
    const voice = { midi, source, gain, damper, level, when: startAt, end: stopAt, dead: false, stopCalled: false };
    if (typeof ctx.startRendering === 'function') {
      voice.stopCalled = true;
      source.stop(stopAt);
    } else {
      const wait = Math.max(20, (stopAt - ctx.currentTime) * 1000);
      setTimeout(() => {
        if (voice.stopCalled) return;
        voice.stopCalled = true;
        try { source.stop(); } catch { /* buffer already ended */ }
      }, wait);
    }
    return voice;
  }

  function playLive(midi, velocity) {
    const previous = live.get(midi);
    if (previous) releaseVoice(previous);
    const voice = spawn(midi, velocity, ctx.currentTime, 24, 1);
    if (voice) live.set(midi, voice);
  }

  function flushPending() {
    if (!library || !pendingLive.size) return;
    const queued = [...pendingLive];
    pendingLive.clear();
    for (const [midi, velocity] of queued) playLive(midi, velocity);
  }

  function whenReady() {
    return loadLibrary(ctx).then(() => flushPending());
  }

  whenReady().catch((error) => console.warn(error));

  return {
    master,
    whenReady,
    isReady: () => !!library,
    noteOn(midi, velocity) {
      try {
        if (!library) {
          pendingLive.set(midi, velocity);
          return;
        }
        playLive(midi, velocity);
      } catch (error) {
        console.warn(error);
      }
    },
    noteOff(midi) {
      pendingLive.delete(midi);
      const voice = live.get(midi);
      if (voice) releaseVoice(voice);
    },
    playScheduled(midi, velocity, when, duration, gainScale = 1) {
      try {
        const voice = spawn(midi, velocity, when, Math.max(0.05, duration), gainScale);
        if (!voice) return;
        scheduled.add(voice);
        if (typeof ctx.startRendering !== 'function') {
          const wait = Math.max(30, (voice.end - ctx.currentTime) * 1000 + 40);
          setTimeout(() => scheduled.delete(voice), wait);
        }
      } catch (error) {
        console.warn(error);
      }
    },
    stopScheduled() {
      for (const voice of scheduled) releaseVoice(voice);
      scheduled.clear();
    },
    stopLive() {
      pendingLive.clear();
      for (const voice of live.values()) releaseVoice(voice);
      live.clear();
    },
    stopAll() {
      this.stopScheduled();
      this.stopLive();
    }
  };
}
