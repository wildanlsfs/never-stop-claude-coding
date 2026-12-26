/** Speech-to-text lokal dengan whisper.cpp; audio tidak pernah keluar dari Mac. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
// launchd punya PATH minim, jadi cari di lokasi Homebrew juga.
const bin = (name: string) => [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`].find((p) => fs.existsSync(p));
const MODELS = ['ggml-large-v3-turbo-q5_0.bin', 'ggml-small-q5_1.bin', 'ggml-small.bin', 'ggml-base.bin'];

export function whisperModel(): string | undefined {
  if (process.env.NSCC_WHISPER_MODEL) return process.env.NSCC_WHISPER_MODEL;
  const dir = path.join(os.homedir(), '.cache', 'whisper-cpp-models');
  return MODELS.map((m) => path.join(dir, m)).find((p) => fs.existsSync(p));
}

let queue: Promise<unknown> = Promise.resolve();

/** Satu per satu: dua transkripsi bersamaan hanya saling memperlambat. */
export function transcribe(audio: Buffer, lang: 'id' | 'en' | 'auto'): Promise<string> {
  const job = queue.then(() => convert(audio, lang));
  queue = job.catch(() => {});
  return job;
}

async function convert(audio: Buffer, lang: string): Promise<string> {
  const ffmpeg = bin('ffmpeg'), whisper = bin('whisper-cli'), model = whisperModel();
  if (!ffmpeg || !whisper || !model) throw new Error('Pengenal suara belum terpasang (butuh ffmpeg, whisper-cpp, dan model ggml).');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nscc-voice-'));
  try {
    const src = path.join(dir, 'in'), wav = path.join(dir, 'in.wav');
    fs.writeFileSync(src, audio);
    await run(ffmpeg, ['-nostdin', '-loglevel', 'error', '-i', src, '-t', '180', '-ar', '16000', '-ac', '1', wav], { timeout: 30_000 });
    const threads = String(Math.min(8, Math.max(2, os.cpus().length / 2)));
    const { stdout } = await run(whisper, ['-m', model, '-f', wav, '-l', lang, '-nt', '-np', '-t', threads], { timeout: 180_000, maxBuffer: 4 << 20 });
    // buang penanda non-ucapan seperti [BLANK_AUDIO] atau (musik)
    return stdout.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
