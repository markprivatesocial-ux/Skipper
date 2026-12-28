import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { MODEL_DIR, UserError } from '../config.js';
import { LARGE_DIR, largeModelReady } from './large-model.js';

const require = createRequire(import.meta.url);
const FILES = {
  encoder: path.join(MODEL_DIR, 'encoder_model.ort'),
  decoder: path.join(MODEL_DIR, 'decoder_model_merged.ort'),
  tokens: path.join(MODEL_DIR, 'tokens.txt'),
  vad: path.join(MODEL_DIR, 'silero_vad.onnx'),
};
const MAX_WAITING = 6;
let loading;

function sherpa() {
  try { return require('sherpa-onnx-node'); } catch {
    throw new UserError('Voice commands aren\'t supported on this computer. Everything else still works.');
  }
}

/** Loads the speech model once, the first time any server turns voice commands on. */
export function loadTranscriber() {
  loading ??= create().catch((error) => { loading = null; throw error; });
  return loading;
}

const exists = (files) => files.every((file) => fs.existsSync(file));
const model = (config, threads) => ({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: { ...config, numThreads: threads, provider: 'cpu' },
});

async function create() {
  if (!exists(Object.values(FILES))) {
    throw new UserError('The speech model isn\'t installed yet. Run setup again on the computer hosting the bot.');
  }
  const { OfflineRecognizer } = sherpa();
  const small = await OfflineRecognizer.createAsync(model({
    moonshine: { encoder: FILES.encoder, mergedDecoder: FILES.decoder }, tokens: FILES.tokens,
  }, 2));
  let large = null;
  let loadingLarge = null;
  const loadLarge = () => (loadingLarge ??= readLarge().finally(() => { loadingLarge = null; }));
  const readLarge = async () => {
    if (large || process.env.SMALL_VOICE_MODEL === '1' || !largeModelReady()) return;
    const file = (name) => path.join(LARGE_DIR, name);
    large = await OfflineRecognizer.createAsync(model({
      transducer: { encoder: file('encoder.int8.onnx'), decoder: file('decoder.int8.onnx'), joiner: file('joiner.int8.onnx') },
      tokens: file('tokens.txt'), modelType: 'nemo_transducer',
    }, Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 2)))));
  };
  // The small model can listen while the larger one loads.
  const { run, stats } = recognitionQueue();
  return {
    loadLarge, stats,
    /**
     * Audio is turned into text in memory on this computer and then dropped.
     * Returns one function per model. `later` lets finished sentences go first. They mishear different things, so the second
     * is worth asking when the first one didn't catch a command.
     */
    opinions: (samples) => [large, small].filter(Boolean).map((recognizer, i) =>
      (active, later = i > 0) => run(recognizer, samples, later, active)),
  };
}

/** One decode at a time across all calls. New speech can displace a queued second opinion. */
export function recognitionQueue() {
  const first = [], retries = [];
  const stats = { overload: 0, errors: 0, empty: 0 };
  let busy = false;

  async function drain() {
    if (busy) return;
    busy = true;
    while (first.length || retries.length) {
      const { recognizer, samples, active, resolve } = first.shift() ?? retries.shift();
      try {
        if (!active()) { resolve(null); continue; }
        const stream = recognizer.createStream();
        stream.acceptWaveform({ samples, sampleRate: 16000 });
        await recognizer.decodeAsync(stream);
        const text = recognizer.getResult(stream).text.trim();
        if (!text) stats.empty++;
        resolve(active() ? text : null);
      } catch {
        stats.errors++;
        resolve('');
      }
    }
    busy = false;
  }

  function run(recognizer, samples, retry = false, active = () => true) {
    if (first.length + retries.length + Number(busy) >= MAX_WAITING) {
      stats.overload++;
      if (retry || !retries.length) return Promise.resolve(null);
      retries.pop().resolve(null);
    }
    return new Promise((resolve) => {
      (retry ? retries : first).push({ recognizer, samples, active, resolve });
      drain();
    });
  }
  return { run, stats };
}

/** Finds where speech starts and stops, so game noise and keyboards aren't transcribed. */
export function createSpeechDetector() {
  const { Vad } = sherpa();
  return new Vad({
    sileroVad: {
      model: FILES.vad, threshold: 0.45, minSpeechDuration: 0.12, minSilenceDuration: 0.15, // the listener decides when a sentence is over
      windowSize: 512, maxSpeechDuration: 10,
    },
    sampleRate: 16000, numThreads: 1, provider: 'cpu', debug: 0,
  }, 20);
}
