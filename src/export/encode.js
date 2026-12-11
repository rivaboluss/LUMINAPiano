import { Muxer, StreamTarget } from 'mp4-muxer';
import { createSynth } from '../audio/synth.js';
import { formatTime } from '../util.js';
import { createExportDisk } from './disk.js';

const TAIL = 1.2;

function yieldToUi() {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });
}

function createBackpressure() {
  let notify = () => {};
  return {
    notify() {
      notify();
    },
    wait(encoder, limit, failed) {
      failed();
      if (encoder.encodeQueueSize <= limit) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (encoder.encodeQueueSize <= limit) {
            notify = () => {};
            resolve();
            return;
          }
          notify = () => {};
          reject(new Error('视频编码超时，请换用最新版 Chrome 或 Edge 再试一次'));
        }, 20000);
        notify = () => {
          try {
            failed();
          } catch (error) {
            clearTimeout(timer);
            notify = () => {};
            reject(error);
            return;
          }
          if (encoder.encodeQueueSize <= limit) {
            clearTimeout(timer);
            notify = () => {};
            resolve();
          }
        };
      });
    }
  };
}

function closeEncoder(encoder) {
  try {
    if (encoder && encoder.state !== 'closed') encoder.close();
  } catch {
    /* already closed */
  }
}

async function firstSupported(kind, candidates) {
  const Encoder = kind === 'video' ? VideoEncoder : AudioEncoder;
  for (const config of candidates) {
    try {
      const support = await Encoder.isConfigSupported(config);
      if (!support.supported) continue;
      const chosen = { ...(support.config || config) };
      if (kind === 'video') chosen.avc = { format: 'avc' };
      return chosen;
    } catch {
      /* try the next profile */
    }
  }
  return null;
}

function videoCodecs(fps) {
  if (fps >= 60) return ['avc1.640032', 'avc1.64002a', 'avc1.4d0032', 'avc1.4d002a', 'avc1.420032', 'avc1.42002a'];
  return ['avc1.640028', 'avc1.4d0028', 'avc1.420028', 'avc1.64001f', 'avc1.4d001f', 'avc1.42001f'];
}

function videoBitrate(width, height, fps) {
  const scale = fps / 30;
  const estimate = width * height * 3.2 * scale;
  return Math.round(Math.min(8_000_000 * scale, Math.max(4_000_000 * scale, estimate)));
}

function videoCandidates(width, height, bitrate, fps, hardwareAcceleration) {
  return videoCodecs(fps).map((codec) => ({
    codec,
    width,
    height,
    bitrate,
    framerate: fps,
    avc: { format: 'avc' },
    hardwareAcceleration,
    latencyMode: 'realtime',
    bitrateMode: 'variable'
  }));
}

async function renderSongAudio(song, { speed, volume, sampleRate, samples, onSlice }) {
  const seconds = samples / sampleRate;
  const left = new Float32Array(samples);
  const right = new Float32Array(samples);
  const gain = Math.pow(Math.min(1, Math.max(0, volume)), 1.25);
  const slice = 8;
  const release = 2.3;
  const reverb = 3.2;
  const slices = Math.max(1, Math.ceil(seconds / slice));
  for (let index = 0; index < slices; index++) {
    const sliceStart = index * slice;
    const sliceEnd = Math.min(seconds, sliceStart + slice);
    const notes = [];
    let audibleUntil = sliceEnd;
    for (const note of song.notes) {
      const when = note.start / speed;
      if (when < sliceStart || when >= sliceEnd) continue;
      notes.push(note);
      audibleUntil = Math.max(audibleUntil, when + Math.max(0.05, (note.end - note.start) / speed) + release);
    }
    onSlice?.((index + 1) / slices);
    if (!notes.length) {
      await yieldToUi();
      continue;
    }
    const renderSeconds = Math.min(seconds - sliceStart, audibleUntil - sliceStart + reverb);
    const length = Math.max(1, Math.ceil(renderSeconds * sampleRate));
    const ctx = new OfflineAudioContext(2, length, sampleRate);
    const synth = createSynth(ctx);
    await synth.whenReady();
    synth.master.gain.setValueAtTime(gain, 0);
    for (const note of notes) {
      const when = note.start / speed - sliceStart;
      const duration = Math.max(0.05, (note.end - note.start) / speed);
      synth.playScheduled(note.midi, note.velocity || 80, when, duration, 1);
    }
    const buffer = await ctx.startRendering();
    const offset = Math.round(sliceStart * sampleRate);
    const mixL = buffer.getChannelData(0);
    const mixR = buffer.getChannelData(1);
    const count = Math.min(buffer.length, samples - offset);
    for (let i = 0; i < count; i++) {
      left[offset + i] += mixL[i];
      right[offset + i] += mixR[i];
    }
    await yieldToUi();
  }
  let peak = 0;
  for (let i = 0; i < samples; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  if (peak > 0.98) {
    const scale = 0.98 / peak;
    for (let i = 0; i < samples; i++) {
      left[i] *= scale;
      right[i] *= scale;
    }
  }
  return {
    sampleRate,
    length: samples,
    numberOfChannels: 2,
    getChannelData(channel) {
      return channel === 0 ? left : right;
    }
  };
}

function addChunk(muxer, kind, chunk, meta, fallbackDuration) {
  const duration = chunk.duration ?? fallbackDuration;
  if (chunk.duration != null) {
    if (kind === 'video') muxer.addVideoChunk(chunk, meta);
    else muxer.addAudioChunk(chunk, meta);
    return;
  }
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  if (kind === 'video') muxer.addVideoChunkRaw(data, chunk.type, chunk.timestamp, duration, meta);
  else muxer.addAudioChunkRaw(data, chunk.type, chunk.timestamp, duration, meta);
}

async function encodeAudio(encoder, buffer, failed, backpressure) {
  const rate = buffer.sampleRate;
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  const chunk = 2048;
  const us = 1e6 / rate;
  for (let offset = 0; offset < buffer.length; offset += chunk) {
    failed();
    const count = Math.min(chunk, buffer.length - offset);
    const data = new Float32Array(count * 2);
    data.set(left.subarray(offset, offset + count), 0);
    data.set(right.subarray(offset, offset + count), count);
    const audio = new AudioData({
      format: 'f32-planar',
      sampleRate: rate,
      numberOfFrames: count,
      numberOfChannels: 2,
      timestamp: Math.round(offset * us),
      data
    });
    try {
      encoder.encode(audio);
    } finally {
      audio.close();
    }
    await backpressure.wait(encoder, 12, failed);
  }
}

export async function encodeSongVideo({ song, canvas, speed, volume, fps, audio = true, filename, paint, onProgress }) {
  const framesPerSecond = Number(fps) === 30 ? 30 : 60;
  const withAudio = audio !== false;
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined' || (withAudio && typeof AudioEncoder === 'undefined')) {
    throw new Error('请使用最新版 Chrome 或 Edge 导出视频');
  }
  const rate = Math.min(1.5, Math.max(0.5, speed || 1));
  const width = canvas.width - (canvas.width % 2);
  const height = canvas.height - (canvas.height % 2);
  if (width < 2 || height < 2) throw new Error('画面尺寸太小，无法导出');

  const bitrate = videoBitrate(width, height, framesPerSecond);
  const hardwareConfig = await firstSupported('video', videoCandidates(width, height, bitrate, framesPerSecond, 'prefer-hardware'));
  const videoConfig = hardwareConfig || await firstSupported('video', videoCandidates(width, height, bitrate, framesPerSecond, 'no-preference'));
  const encoderName = hardwareConfig ? '显卡编码' : '处理器编码';
  const audioConfig = withAudio ? await firstSupported('audio', [{
    codec: 'mp4a.40.2',
    sampleRate: 48000,
    numberOfChannels: 2,
    bitrate: 160000
  }]) : null;
  if (!videoConfig) {
    throw new Error(framesPerSecond >= 60
      ? '当前浏览器不能导出 60 帧的 1080p 视频，请换用最新版 Chrome 或 Edge，或先改成 30 帧'
      : '当前浏览器不能导出可拖动进度的 MP4，请换用最新版 Chrome 或 Edge');
  }
  if (withAudio && !audioConfig) throw new Error('当前浏览器不能导出带声音的 MP4，请换用最新版 Chrome 或 Edge，或关掉导出声音');

  const sampleRate = audioConfig?.sampleRate || 48000;
  const frameUs = Math.round(1e6 / framesPerSecond);
  const frameCount = Math.max(1, Math.round((song.duration / rate + TAIL) * framesPerSecond));
  const samples = Math.max(1, Math.round((frameCount * frameUs / 1e6) * sampleRate));
  const dt = frameUs / 1e6;

  let audioBuffer = null;
  if (withAudio) {
    onProgress?.(0.03, `正在生成声音，同时准备${encoderName}。可以先去别的窗口。`, '正在生成声音');
    await yieldToUi();
    audioBuffer = await renderSongAudio(song, {
      speed: rate,
      volume,
      sampleRate,
      samples,
      onSlice: (ratio) => {
        const pct = Math.round(3 + ratio * 7);
        onProgress?.(pct / 100, `正在生成声音，同时准备${encoderName}。可以先去别的窗口。`, `正在生成声音 ${pct}%`);
      }
    });
  }

  const disk = createExportDisk();
  let finished = false;
  try {
    await disk.open();
  } catch (error) {
    await disk.abort();
    throw error;
  }
  let videoEncoder = null;
  let audioEncoder = null;
  try {
  const target = new StreamTarget({
    chunked: true,
    chunkSize: 8 * 1024 * 1024,
    onData(data, position) {
      disk.write(data, position);
    }
  });
  const muxerOptions = {
    target,
    video: { codec: 'avc', width, height, frameRate: framesPerSecond },
    fastStart: {
      expectedVideoChunks: frameCount + 256,
      ...(withAudio ? { expectedAudioChunks: Math.ceil(samples / 1024) + 64 } : {})
    },
    firstTimestampBehavior: 'offset'
  };
  if (withAudio) muxerOptions.audio = { codec: 'aac', numberOfChannels: 2, sampleRate };
  const muxer = new Muxer(muxerOptions);

  let encoderError = null;
  const failed = () => {
    if (encoderError) throw encoderError;
  };
  const report = (error) => {
    encoderError = error instanceof Error ? error : new Error(String(error?.message || '视频编码失败'));
  };
  const videoPressure = createBackpressure();
  const audioPressure = createBackpressure();
  videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        addChunk(muxer, 'video', chunk, meta, frameUs);
      } catch (error) {
        report(error);
      }
      videoPressure.notify();
    },
    error: report
  });
  audioEncoder = withAudio ? new AudioEncoder({
    output: (chunk, meta) => {
      try {
        addChunk(muxer, 'audio', chunk, meta, Math.round(1024e6 / sampleRate));
      } catch (error) {
        report(error);
      }
      audioPressure.notify();
    },
    error: report
  }) : null;

    videoEncoder.configure(videoConfig);
    if (withAudio) {
      audioEncoder.configure(audioConfig);
      onProgress?.(0.1, `正在用${encoderName}渲染，并写入磁盘。可以先去别的窗口，不要关闭这个页面。`, `10% · 0:00 / ${formatTime(song.duration)}`);
      await encodeAudio(audioEncoder, audioBuffer, failed, audioPressure);
      audioBuffer = null;
      await audioEncoder.flush();
      failed();
    } else {
      onProgress?.(0.08, `正在用${encoderName}渲染，并写入磁盘。可以先去别的窗口，不要关闭这个页面。`, `8% · 0:00 / ${formatTime(song.duration)}`);
      await yieldToUi();
    }

    for (let i = 0; i < frameCount; i++) {
      failed();
      const wall = (i * frameUs) / 1e6;
      const songTime = Math.min(song.duration, wall * rate);
      paint(songTime, dt, wall);
      const frame = new VideoFrame(canvas, {
        timestamp: i * frameUs,
        duration: frameUs,
        alpha: 'discard'
      });
      try {
        videoEncoder.encode(frame, { keyFrame: i % framesPerSecond === 0 });
      } finally {
        frame.close();
      }
      await videoPressure.wait(videoEncoder, 24, failed);
      failed();
      if (i % 120 === 0 || i === frameCount - 1) {
        const ratio = 0.12 + 0.84 * ((i + 1) / frameCount);
        const pct = Math.round(ratio * 100);
        onProgress?.(
          ratio,
          `正在用${encoderName}渲染，并写入磁盘。可以先去别的窗口，不要关闭这个页面。`,
          `${pct}% · ${formatTime(songTime)} / ${formatTime(song.duration)}`
        );
        await disk.drain();
        await yieldToUi();
      }
    }

    await videoEncoder.flush();
    failed();
    await disk.drain();
    onProgress?.(0.99, '正在把视频写入磁盘，下载会自动弹出。', '100%');
    await yieldToUi();
    muxer.finalize();
    await disk.drain();
    const saved = await disk.finish(filename || 'Lumina.mp4');
    finished = true;
    return saved;
  } catch (error) {
    if (!finished) await disk.abort();
    if (encoderError) throw new Error(encoderError.message || '视频编码失败');
    throw error;
  } finally {
    closeEncoder(videoEncoder);
    closeEncoder(audioEncoder);
  }
}
