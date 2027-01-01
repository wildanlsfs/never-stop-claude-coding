// nscc-tinyasr: <model.tzf> <silero_vad.onnx> <bahasa> < audio f32le 16 kHz mono
// Mencetak satu larik JSON kata per baris.
#include <stdio.h>
#include <stdlib.h>
#include "tinyasr.h"

static void drain(tinyasr_file *f) {
    const char *words;
    while ((words = tinyasr_file_next(f))) puts(words);
}

int main(int argc, char **argv) {
    if (argc != 4) { fprintf(stderr, "pakai: %s model vad bahasa\n", argv[0]); return 2; }
    char err[512] = "";
    tinyasr_models *m = tinyasr_load_file(argv[1], argv[2], err, sizeof err);
    if (!m) { fprintf(stderr, "%s\n", err); return 1; }
    tinyasr_set_threads(m, 4);
    tinyasr_file *f = tinyasr_file_new(m, argv[3], 0, err, sizeof err);
    if (!f) { fprintf(stderr, "%s\n", err); return 1; }
    float pcm[16000];
    size_t n;
    while ((n = fread(pcm, sizeof *pcm, 16000, stdin)) > 0) { tinyasr_file_push(f, pcm, n); drain(f); }
    tinyasr_file_finish(f);
    drain(f);
    tinyasr_file_free(f);
    tinyasr_free(m);
    return 0;
}
