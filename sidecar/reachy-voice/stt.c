/*
 * reachy-stt: turns one utterance into text with whisper.cpp (bob#356 V2b).
 *
 *   reachy-stt <model file>
 *
 * It reads 16 kHz, 16-bit, mono, little-endian sound on stdin until its end,
 * writes the text and one NUL byte to stdout and ends. Whoever reads the answer
 * knows by the NUL that it is whole. build-stt.sh builds the program, and it is
 * meant to run under reachy-stt.sb.
 */
#define _DARWIN_C_SOURCE /* sigaction and the rest of POSIX beside -std=c11 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>

#include "whisper.h"

/* The exit codes. */
enum {
    STT_OK = 0,         /* the text and the NUL were written; only the NUL when whisper.cpp found none */
    STT_USAGE = 10,     /* not exactly one argument */
    STT_SETUP = 11,     /* stderr, the core limit, the signals or the core count failed */
    STT_READ = 12,      /* reading stdin failed */
    STT_EMPTY = 13,     /* no sound at all */
    STT_TOO_LONG = 14,  /* more than MAX_SOUND bytes */
    STT_ODD = 15,       /* an odd number of bytes */
    STT_MODEL = 16,     /* whisper.cpp could not load the model */
    STT_WHISPER = 17,   /* whisper.cpp failed on the sound, or aborted (also on a damaged model) */
    STT_TEXT_LONG = 18, /* more than MAX_TEXT bytes of text */
    STT_WRITE = 19,     /* stdout did not take the whole text and the NUL */
    STT_DEADLINE = 20,  /* DEADLINE_SECONDS were over */
};

#define MAX_SOUND 544000 /* bytes: 17 s */
#define MAX_TEXT 4096    /* bytes, without the NUL */
#define MAX_THREADS 8
#define DEADLINE_SECONDS 5

/* One byte more than is allowed, to notice sound that is too long. */
static unsigned char sound[MAX_SOUND + 1];
static float samples[MAX_SOUND / 2];
static char text[MAX_TEXT + 1];

/* A plain loop, because a signal handler runs it: memset_s is not among the
 * functions that macOS allows there. volatile keeps the writes. */
static void wipe(volatile unsigned char *at, size_t size) {
    while (size-- > 0) *at++ = 0;
}

/* Ends the process. Overwrites the three buffers above first; whisper.cpp's own
 * copies are not touched. */
static _Noreturn void leave(int code) {
    wipe(sound, sizeof(sound));
    wipe((volatile unsigned char *)samples, sizeof(samples));
    wipe((volatile unsigned char *)text, sizeof(text));
    _exit(code);
}

/* SIGALRM is the deadline; SIGABRT is whisper.cpp giving up. */
static void on_signal(int sig) {
    leave(sig == SIGALRM ? STT_DEADLINE : STT_WHISPER);
}

static void drop_log(enum ggml_log_level level, const char *message, void *data) {
    (void)level;
    (void)message;
    (void)data;
}

/* whisper.cpp's messages can hold the text, and stderr can be the connection. */
static void silence_stderr(void) {
    int null = open("/dev/null", O_WRONLY);
    if (null < 0 || dup2(null, STDERR_FILENO) < 0) leave(STT_SETUP);
    if (null != STDERR_FILENO) close(null);
}

/* The deadline holds even if the parent had blocked or ignored the signal. A
 * reader that has gone is an error of write(), not a signal. */
static void set_deadline(void) {
    sigset_t none;
    sigemptyset(&none);
    struct sigaction ending = {.sa_handler = on_signal};
    sigemptyset(&ending.sa_mask);
    if (sigaction(SIGALRM, &ending, NULL) != 0 || sigaction(SIGABRT, &ending, NULL) != 0 ||
        signal(SIGPIPE, SIG_IGN) == SIG_ERR || sigprocmask(SIG_SETMASK, &none, NULL) != 0)
        leave(STT_SETUP);
    alarm(DEADLINE_SECONDS);
}

/* Reads stdin to its end, or to one byte more than MAX_SOUND. */
static size_t read_sound(void) {
    size_t size = 0;
    while (size < sizeof(sound)) {
        ssize_t got = read(STDIN_FILENO, sound + size, sizeof(sound) - size);
        if (got < 0 && errno == EINTR) continue;
        if (got < 0) leave(STT_READ);
        if (got == 0) break;
        size += (size_t)got;
    }
    return size;
}

static int thread_count(void) {
    long cores = sysconf(_SC_NPROCESSORS_ONLN);
    if (cores < 1) leave(STT_SETUP);
    return cores < MAX_THREADS ? (int)cores : MAX_THREADS;
}

/* Turns count samples into text; returns the text's length in bytes. */
static size_t transcribe(const char *model, size_t count) {
    struct whisper_context_params loading = whisper_context_default_params();
    loading.use_gpu = false;
    struct whisper_context *whisper = whisper_init_from_file_with_params(model, loading);
    if (whisper == NULL) leave(STT_MODEL);

    struct whisper_full_params params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    params.n_threads = thread_count();
    params.language = "en";
    params.no_context = true;
    params.no_timestamps = true;
    params.single_segment = true;
    params.print_progress = false;
    params.print_realtime = false;
    params.print_timestamps = false;
    params.print_special = false;
    if (whisper_full(whisper, params, samples, (int)count) != 0) leave(STT_WHISPER);

    size_t length = 0;
    for (int i = 0; i < whisper_full_n_segments(whisper); i++) {
        const char *part = whisper_full_get_segment_text(whisper, i);
        size_t size = strlen(part);
        if (size > MAX_TEXT - length) leave(STT_TEXT_LONG);
        memcpy(text + length, part, size);
        length += size;
    }
    return length;
}

int main(int argc, char **argv) {
    silence_stderr();
    const struct rlimit no_core = {0, 0};
    if (setrlimit(RLIMIT_CORE, &no_core) != 0) leave(STT_SETUP);
    set_deadline();
    whisper_log_set(drop_log, NULL);

    if (argc != 2) leave(STT_USAGE);
    size_t size = read_sound();
    if (size == 0) leave(STT_EMPTY);
    if (size > MAX_SOUND) leave(STT_TOO_LONG);
    if (size % 2 != 0) leave(STT_ODD);
    for (size_t i = 0; i < size / 2; i++) {
        int16_t sample = (int16_t)(sound[2 * i] | sound[2 * i + 1] << 8);
        samples[i] = (float)sample / 32768.0f;
    }

    size_t length = transcribe(argv[1], size / 2);
    text[length++] = '\0';
    /* One write for the text and its end. */
    if (write(STDOUT_FILENO, text, length) != (ssize_t)length) leave(STT_WRITE);
    leave(STT_OK);
}
