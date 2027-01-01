/** Speech-to-text lokal (TinyASR, cadangan whisper.cpp); audio tidak pernah keluar dari Mac. */
import { execFile, spawn } from 'node:child_process';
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

const TINY_MODELS = { id: 'id-ms.tzf', en: 'en-ru-uk.tzf' } as const;

/** Berkas TinyASR untuk satu bahasa, bila terpasang (scripts/install-tinyasr.sh). Mode "auto" tetap ke Whisper. */
export function tinyFiles(lang: string, dir = path.join(os.homedir(), '.cache', 'nscc-tinyasr')): string[] | undefined {
  if (lang !== 'id' && lang !== 'en') return;
  const files = ['nscc-tinyasr', TINY_MODELS[lang], 'silero_vad.onnx'].map((f) => path.join(dir, f));
  return files.every((f) => fs.existsSync(f)) ? files : undefined;
}

/** Keluaran pembantu: satu larik JSON kata per baris. */
export function tinyText(stdout: string): string {
  const words: { text: string; join?: boolean }[] = stdout.split('\n').filter(Boolean).flatMap((l) => JSON.parse(l));
  // "..." di akhir hanya tanda kalimat dianggap belum selesai, bukan ucapan
  return words.map((w, i) => (i && !w.join ? ' ' : '') + w.text).join('').replace(/\s*(\.{3}|…)$/, '').trim();
}

function runTiny([cli, model, vad]: string[], lang: string, pcm: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, [model, vad, lang], { timeout: 60_000 });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('error', reject);
    child.stdin.on('error', () => {}); // kegagalan dilaporkan lewat kode keluar
    child.on('close', (code) => {
      try {
        if (code !== 0) throw new Error(err.trim() || `nscc-tinyasr keluar dengan kode ${code}`);
        resolve(tinyText(out));
      } catch (e) { reject(e); }
    });
    child.stdin.end(pcm);
  });
}

let queue: Promise<unknown> = Promise.resolve();

/** Satu per satu: dua transkripsi bersamaan hanya saling memperlambat. */
export function transcribe(audio: Buffer, lang: 'id' | 'en' | 'auto'): Promise<string> {
  const job = queue.then(() => convert(audio, lang));
  queue = job.catch(() => {});
  return job;
}

async function convert(audio: Buffer, lang: string): Promise<string> {
  const ffmpeg = bin('ffmpeg'), whisper = bin('whisper-cli'), model = whisperModel(), tiny = tinyFiles(lang);
  const canWhisper = !!(whisper && model);
  if (!ffmpeg || (!tiny && !canWhisper)) throw new Error('Pengenal suara belum terpasang (butuh ffmpeg, lalu TinyASR atau whisper-cpp).');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nscc-voice-'));
  const toPcm = (src: string, out: string, extra: string[] = []) =>
    run(ffmpeg, ['-nostdin', '-loglevel', 'error', '-i', src, '-t', '180', '-ar', '16000', '-ac', '1', ...extra, out], { timeout: 30_000 });
  try {
    const src = path.join(dir, 'in');
    fs.writeFileSync(src, audio);
    if (tiny) {
      const raw = path.join(dir, 'in.raw');
      await toPcm(src, raw, ['-f', 'f32le']);
      try {
        return await runTiny(tiny, lang, fs.readFileSync(raw));
      } catch (e) {
        if (!canWhisper) throw e;
        console.error('[suara] TinyASR gagal, pakai Whisper:', (e as Error).message);
      }
    }
    const wav = path.join(dir, 'in.wav');
    await toPcm(src, wav);
    const threads = String(Math.min(8, Math.max(2, os.cpus().length / 2)));
    const { stdout } = await run(whisper!, ['-m', model!, '-f', wav, '-l', lang, '-nt', '-np', '-t', threads], { timeout: 180_000, maxBuffer: 4 << 20 });
    // buang penanda non-ucapan seperti [BLANK_AUDIO] atau (musik)
    return stdout.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
