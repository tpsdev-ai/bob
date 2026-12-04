/*
 * voice-launcher: the reachy-voice sidecar's intended microphone grant holder
 * (bob#356 V2b, slice 1a). Capture is off in this release; nothing it starts
 * requests the microphone yet.
 *
 * macOS attributes a microphone request to a "responsible" process. A platform
 * binary (/usr/bin/sandbox-exec) cannot hold a grant, and a grant to an
 * interpreter covers every script it runs, so the launch job is led by this
 * small signed Mach-O instead. It carries NSMicrophoneUsageDescription in an
 * embedded __TEXT,__info_plist. That a request made by the sandbox-exec child
 * is attributed to this launcher is UNVERIFIED until the grant probe measures
 * it on the host (RUNBOOK step 7).
 *
 * It spawns ONE command shape: launch.py's sandbox-exec chain. Every token of
 * that chain is fixed here except two, which the launcher checks only for
 * form and does not derive:
 *
 *   - a Python version V (one to three digits, a dot, one to three digits),
 *     which fixes PYTHON_PREFIX to CLT_PYTHON/Versions/V and the interpreter
 *     to CLT_PYTHON/Versions/V/bin/pythonV;
 *   - a model sha256: any 64 lowercase hexadecimal digits.
 *
 * So it also accepts a version or a hash other than the ones launch.py derives
 * on this host; launch.py --check compares the deployed plist with the
 * derivation itself.
 *
 * Any other argv, and any run as root (the plist carries no UserName, so a
 * job loaded into the system domain would otherwise run the sidecar as root),
 * is refused with a fixed code on stderr and exit status 64. Nothing is
 * spawned on a refusal. The launcher never execs: it spawns the chain as a
 * child (run_child) with a fixed environment, default signal dispositions, an
 * empty signal mask and only fds 0-2, forwards SIGTERM, SIGINT, SIGHUP and
 * SIGQUIT to it, stays alive until it exits and exits with its status. Its
 * only child is /usr/bin/sandbox-exec.
 */

#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#define INSTALL "/usr/local/libexec/bob/reachy-voice"
#define PIPER "/usr/local/libexec/bob/piper"
#define STATE "/usr/local/var/bob/reachy-voice"
#define CLT_PYTHON "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework"
#define VERSIONS CLT_PYTHON "/Versions/"

#define EXIT_REFUSED 64
#define EXIT_SPAWN_FAILED 71

enum kind { LITERAL, PREFIX_PARAM, INTERPRETER, MODEL_SHA256 };

struct token {
    enum kind kind;
    const char *text;
};

/* launch.py's chain (launch_spec, ProgramArguments[1:]), token by token. */
static const struct token COMMAND[] = {
    {LITERAL, "/usr/bin/sandbox-exec"},
    {LITERAL, "-f"},
    {LITERAL, INSTALL "/reachy-voice.sb"},
    {LITERAL, "-D"},
    {PREFIX_PARAM, "PYTHON_PREFIX=" VERSIONS},
    {LITERAL, "-D"},
    {LITERAL, "SIDECAR_DIR=" INSTALL},
    {LITERAL, "-D"},
    {LITERAL, "TTS_DIR=" PIPER},
    {LITERAL, "-D"},
    {LITERAL, "PLAYER=/usr/bin/afplay"},
    {LITERAL, "-D"},
    {LITERAL, "WORK_DIR=" STATE "/work"},
    {LITERAL, "-D"},
    {LITERAL, "SOCKET=" STATE "/run/voice.sock"},
    {INTERPRETER, NULL},
    {LITERAL, "-I"},
    {LITERAL, INSTALL "/sidecar.py"},
    {LITERAL, "--socket"},
    {LITERAL, STATE "/run/voice.sock"},
    {LITERAL, "--work-dir"},
    {LITERAL, STATE "/work"},
    {LITERAL, "--piper"},
    {LITERAL, PIPER "/piper"},
    {LITERAL, "--piper-model"},
    {LITERAL, PIPER "/voice.onnx"},
    {LITERAL, "--piper-model-sha256"},
    {MODEL_SHA256, NULL},
    {LITERAL, "--player"},
    {LITERAL, "/usr/bin/afplay"},
    {LITERAL, "--device-mute"},
    {LITERAL, "absent"},
    {LITERAL, "--socket-mode"},
    {LITERAL, "0660"},
};
#define COMMAND_LENGTH (sizeof(COMMAND) / sizeof(COMMAND[0]))

/* The spawned chain's whole environment (launchd's default daemon PATH). */
static char *const CHILD_ENV[] = {"PATH=/usr/bin:/bin:/usr/sbin:/sbin", NULL};

static int sha256_hex(const char *value) {
    size_t i = 0;
    for (; value[i] != '\0'; i++) {
        char c = value[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
    }
    return i == 64;
}

/* A Python version: one to three digits, a dot, one to three digits. */
static int python_version(const char *value) {
    size_t major = strspn(value, "0123456789");
    if (major < 1 || major > 3 || value[major] != '.') return 0;
    size_t minor = strspn(value + major + 1, "0123456789");
    return minor >= 1 && minor <= 3 && value[major + 1 + minor] == '\0';
}

/* 1 when args (argv without argv[0]) has the fixed command shape, else 0. */
static int fixed_command(int count, char *const *args) {
    if (count < 0 || (size_t)count != COMMAND_LENGTH) return 0;
    const char *version = NULL;
    for (size_t i = 0; i < COMMAND_LENGTH; i++) {
        const char *arg = args[i];
        const struct token *expected = &COMMAND[i];
        switch (expected->kind) {
        case LITERAL:
            if (strcmp(arg, expected->text) != 0) return 0;
            break;
        case PREFIX_PARAM: {
            size_t length = strlen(expected->text);
            if (strncmp(arg, expected->text, length) != 0) return 0;
            version = arg + length;
            if (!python_version(version)) return 0;
            break;
        }
        case INTERPRETER: {
            /* VERSIONS V "/bin/python" V, with V the prefix's version. */
            size_t root = strlen(VERSIONS), v = version ? strlen(version) : 0;
            if (v == 0 || strncmp(arg, VERSIONS, root) != 0) return 0;
            if (strncmp(arg + root, version, v) != 0) return 0;
            if (strncmp(arg + root + v, "/bin/python", 11) != 0) return 0;
            if (strcmp(arg + root + v + 11, version) != 0) return 0;
            break;
        }
        case MODEL_SHA256:
            if (!sha256_hex(arg)) return 0;
            break;
        }
    }
    return 1;
}

/* The fixed refusal code for this invocation, or NULL when it may spawn. */
static const char *refusal(int count, char *const *args, uid_t uid, uid_t euid) {
    if (uid == 0 || euid == 0) return "VOICE_LAUNCHER_ROOT_REFUSED";
    if (!fixed_command(count, args)) return "VOICE_LAUNCHER_ARGV_REFUSED";
    return NULL;
}

static const int FORWARDED[] = {SIGTERM, SIGINT, SIGHUP, SIGQUIT};
#define FORWARDED_COUNT (sizeof(FORWARDED) / sizeof(FORWARDED[0]))
static volatile sig_atomic_t child_pid = 0;

static void forward(int signal_number) {
    pid_t pid = (pid_t)child_pid;
    if (pid > 0) kill(pid, signal_number);
}

/* Spawn path with args as a child and wait for it: a fixed environment,
 * default dispositions, an empty signal mask and only fds 0-2 in the child;
 * the forwarded signals passed on to it; its status returned (128 + the
 * signal number when a signal ended it). main passes the validated command. */
static int run_child(const char *path, char *const *args) {
    /* Hold the forwarded signals until the child's pid is known. */
    sigset_t forwarded, empty;
    sigemptyset(&forwarded);
    sigemptyset(&empty);
    for (size_t i = 0; i < FORWARDED_COUNT; i++) sigaddset(&forwarded, FORWARDED[i]);
    sigprocmask(SIG_BLOCK, &forwarded, NULL);
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = forward;
    sigemptyset(&action.sa_mask);
    for (size_t i = 0; i < FORWARDED_COUNT; i++) sigaction(FORWARDED[i], &action, NULL);

    /* The child starts with default dispositions, an empty signal mask and
     * only stdin, stdout and stderr open. */
    posix_spawnattr_t attributes;
    posix_spawn_file_actions_t files;
    sigset_t defaults;
    sigfillset(&defaults);
    sigdelset(&defaults, SIGKILL);
    sigdelset(&defaults, SIGSTOP);
    if (posix_spawnattr_init(&attributes) != 0 || posix_spawn_file_actions_init(&files) != 0) {
        fprintf(stderr, "voice-launcher: VOICE_LAUNCHER_SPAWN_FAILED\n");
        return EXIT_SPAWN_FAILED;
    }
    int setup = posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK |
                                                          POSIX_SPAWN_CLOEXEC_DEFAULT);
    setup |= posix_spawnattr_setsigdefault(&attributes, &defaults);
    setup |= posix_spawnattr_setsigmask(&attributes, &empty);
    for (int fd = 0; fd <= 2; fd++) setup |= posix_spawn_file_actions_addinherit_np(&files, fd);
    pid_t pid = 0;
    int spawned = setup ? EINVAL
                        : posix_spawn(&pid, path, &files, &attributes, args, CHILD_ENV);
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attributes);
    if (spawned != 0) {
        fprintf(stderr, "voice-launcher: VOICE_LAUNCHER_SPAWN_FAILED\n");
        return EXIT_SPAWN_FAILED;
    }
    child_pid = pid;
    sigprocmask(SIG_UNBLOCK, &forwarded, NULL);

    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) {
            fprintf(stderr, "voice-launcher: VOICE_LAUNCHER_WAIT_FAILED\n");
            return EXIT_SPAWN_FAILED;
        }
    }
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 1;
}

int main(int argc, char **argv) {
    const char *refused = refusal(argc - 1, argv + 1, getuid(), geteuid());
    if (refused != NULL) {
        fprintf(stderr, "voice-launcher: %s\n", refused);
        return EXIT_REFUSED;
    }
    return run_child(COMMAND[0].text, argv + 1);
}
