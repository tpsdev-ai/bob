/*
 * voice-launcher: the reachy-voice sidecar's intended microphone grant holder
 * (bob#356 V2b, slice 1a). The sidecar that it starts opens the microphone only
 * for a client that asks for capture, as bob does with voice.capture: true. Its grant
 * probe (below) tries the default input when an operator runs it.
 *
 * macOS attributes a microphone request to a "responsible" process. A platform
 * binary (/usr/bin/sandbox-exec) cannot hold a grant, and a grant to an
 * interpreter covers every script it runs, so the launch job is led by this
 * small signed Mach-O instead. It carries NSMicrophoneUsageDescription in an
 * embedded __TEXT,__info_plist. That a request made by the sandbox-exec child
 * is attributed to this launcher is UNVERIFIED.
 *
 * It accepts two argv shapes. The first is launch.py's sandbox-exec chain.
 * Every token of that chain is fixed here except two, which the launcher
 * checks only for form and does not derive:
 *
 *   - a Python version V (one to three digits, a dot, one to three digits),
 *     which fixes PYTHON_PREFIX to CLT_PYTHON/Versions/V and the interpreter
 *     to CLT_PYTHON/Versions/V/bin/pythonV;
 *   - a model sha256: any 64 lowercase hexadecimal digits.
 *
 * So it also accepts a version or a hash other than the ones launch.py derives
 * on this host; launch.py --check compares the deployed plist with the
 * derivation itself. The second is the single token --grant-probe (RUNBOOK
 * step 7), described at grant_probe.
 *
 * Any other argv, and any run as root (the plist carries no UserName, so a
 * job loaded into the system domain would otherwise run the sidecar as root),
 * is refused with a fixed code on stderr and exit status 64. For the chain the
 * launcher never execs: it spawns the chain as a child (run_child) with a
 * fixed environment, default signal dispositions, an empty signal mask and
 * only fds 0-2, forwards SIGTERM, SIGINT, SIGHUP and SIGQUIT to it, stays alive
 * until it exits and exits with its status. Its only child is
 * /usr/bin/sandbox-exec.
 */

#include <errno.h>
#include <pwd.h>
#include <signal.h>
#include <spawn.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#define INSTALL "/usr/local/libexec/bob/reachy-voice"
#define PIPER "/usr/local/libexec/bob/piper"
#define STATE "/usr/local/var/bob/reachy-voice"
#define STT_MODEL "/usr/local/libexec/bob/stt/ggml-small.en.bin"
#define MICROPHONE_RECORD "/usr/local/libexec/bob/reachy-voice/microphone.record"
#define CLT_PYTHON "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework"
#define VERSIONS CLT_PYTHON "/Versions/"

/* The grant probe's account and console. Its test harnesses define other
 * values; build-voice-launcher.sh defines none. */
#ifndef SIDECAR_USER
#define SIDECAR_USER "jarvis-sidecar"
#endif
#ifndef CONSOLE_PATH
#define CONSOLE_PATH "/dev/console"
#endif
#define GRANT_PROBE "--grant-probe"
#define CAPTURE_SECONDS 1.0
#define WATCHDOG_SECONDS 2

#define EXIT_REFUSED 64
#define EXIT_PROBE_NOT_SIDECAR 65
#define EXIT_PROBE_LAUNCHD 66
#define EXIT_PROBE_NO_TTY 67
#define EXIT_PROBE_CONSOLE 68
#define EXIT_PROBE_NO_IDENTITY 69
#define EXIT_PROBE_CAPTURE_FAILED 70
#define EXIT_SPAWN_FAILED 71
#define EXIT_PROBE_WATCHDOG 72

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
    {LITERAL, "WORK_DIR=" STATE "/work"},
    {LITERAL, "-D"},
    {LITERAL, "SOCKET=" STATE "/run/voice.sock"},
    {LITERAL, "-D"},
    {LITERAL, "STT_SOCKET=" STATE "/run/stt.sock"},
    {LITERAL, "-D"},
    {LITERAL, "STT_MODEL=" STT_MODEL},
    {LITERAL, "-D"},
    {LITERAL, "MICROPHONE=" MICROPHONE_RECORD},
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
    {LITERAL, "--device-mute"},
    {LITERAL, "absent"},
    {LITERAL, "--socket-mode"},
    {LITERAL, "0660"},
    {LITERAL, "--stt-socket"},
    {LITERAL, STATE "/run/stt.sock"},
    {LITERAL, "--stt-model"},
    {LITERAL, STT_MODEL},
    {LITERAL, "--microphone"},
    {LITERAL, MICROPHONE_RECORD},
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

/* 1 when args (argv without argv[0]) is the grant probe's one token, else 0. */
static int grant_probe_command(int count, char *const *args) {
    return count == 1 && strcmp(args[0], GRANT_PROBE) == 0;
}

/* The fixed refusal code for this invocation, or NULL when it may run. */
static const char *refusal(int count, char *const *args, uid_t uid, uid_t euid) {
    if (uid == 0 || euid == 0) return "VOICE_LAUNCHER_ROOT_REFUSED";
    if (!grant_probe_command(count, args) && !fixed_command(count, args))
        return "VOICE_LAUNCHER_ARGV_REFUSED";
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

/* ─── the grant probe ─────────────────────────────────────────────────────
 *
 * voice-launcher --grant-probe opens the default input for CAPTURE_SECONDS and
 * prints two things on stdout: whether a frame with a nonzero sample arrived
 * (nonzero_frames=1 or 0), and the code identity it ran as (identifier=,
 * cdhash=, teamid= and requirement=, read from the Security framework on
 * itself; teamid=none when the signature carries no Team ID, as an ad-hoc one
 * does; requirement= is its designated requirement). The samples stay in
 * the audio queue's buffers: the probe counts them, and copies, writes, prints
 * or sends none. Which identity TCC attributed the request to is not read
 * here: the operator reads it on the host (RUNBOOK step 7).
 *
 * Before any audio call it refuses, in this order, each with a fixed code on
 * stderr and a fixed exit status: root (refusal, above); a uid or euid that is
 * not SIDECAR_USER's, or no such account; a launchd context (XPC_SERVICE_NAME
 * set to anything other than "0", or parent pid 1); stdin or stdout not a
 * terminal; CONSOLE_PATH not owned by SIDECAR_USER, or a failed stat(2) of it;
 * no signing identifier, cdhash or designated requirement.
 * A watchdog armed before the capture ends the process with its own exit
 * status, and no message, if the capture has not returned WATCHDOG_SECONDS
 * later: its handler does no I/O, so a full stderr cannot hold the process
 * open. These checks run inside the process they guard: they are depth, not
 * the boundary. */

struct probe_code {
    const char *code;
    int status;
};
static const struct probe_code NOT_SIDECAR = {"VOICE_LAUNCHER_PROBE_NOT_SIDECAR",
                                                 EXIT_PROBE_NOT_SIDECAR};
static const struct probe_code LAUNCHD = {"VOICE_LAUNCHER_PROBE_LAUNCHD", EXIT_PROBE_LAUNCHD};
static const struct probe_code NO_TTY = {"VOICE_LAUNCHER_PROBE_NO_TTY", EXIT_PROBE_NO_TTY};
static const struct probe_code CONSOLE = {"VOICE_LAUNCHER_PROBE_CONSOLE", EXIT_PROBE_CONSOLE};

/* The probe's refusal for a process with this uid and euid (main passes
 * getuid() and geteuid()), or NULL when every check passes. */
static const struct probe_code *probe_refusal(uid_t uid, uid_t euid) {
    const struct passwd *account = getpwnam(SIDECAR_USER);
    if (account == NULL || uid != account->pw_uid || euid != account->pw_uid) return &NOT_SIDECAR;
    uid_t sidecar = account->pw_uid;
    const char *service = getenv("XPC_SERVICE_NAME");
    if ((service != NULL && strcmp(service, "0") != 0) || getppid() == 1) return &LAUNCHD;
    if (!isatty(STDIN_FILENO) || !isatty(STDOUT_FILENO)) return &NO_TTY;
    struct stat console;
    if (stat(CONSOLE_PATH, &console) != 0 || console.st_uid != sidecar) return &CONSOLE;
    return NULL;
}

/* The code identity the probe prints. */
struct signing_identity {
    char identifier[256];
    char cdhash[129];
    char teamid[64];
    char requirement[2048];
};

#ifndef PROBE_IDENTITY
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>

/* This process's signing identifier, cdhash (lowercase hex), Team ID ("none"
 * when absent) and designated requirement, from the Security framework on
 * itself; 0 when the identifier, the cdhash or the requirement is missing or
 * does not fit, or a Team ID present does not fit. */
static int code_identity(struct signing_identity *identity) {
    SecCodeRef self = NULL;
    CFDictionaryRef information = NULL;
    CFStringRef requirement = NULL;
    int found = 0;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &self) == errSecSuccess &&
        SecCodeCopySigningInformation(self,
                                      kSecCSSigningInformation | kSecCSRequirementInformation,
                                      &information) == errSecSuccess) {
        CFTypeRef name = CFDictionaryGetValue(information, kSecCodeInfoIdentifier);
        CFTypeRef unique = CFDictionaryGetValue(information, kSecCodeInfoUnique);
        CFTypeRef team = CFDictionaryGetValue(information, kSecCodeInfoTeamIdentifier);
        CFTypeRef designated =
            CFDictionaryGetValue(information, kSecCodeInfoDesignatedRequirement);
        int team_read =
            team == NULL ? snprintf(identity->teamid, sizeof identity->teamid, "none") > 0
                         : CFGetTypeID(team) == CFStringGetTypeID() &&
                               CFStringGetCString(team, identity->teamid,
                                                  (CFIndex)sizeof identity->teamid,
                                                  kCFStringEncodingUTF8);
        if (designated != NULL && CFGetTypeID(designated) == SecRequirementGetTypeID() &&
            SecRequirementCopyString((SecRequirementRef)designated, kSecCSDefaultFlags,
                                     &requirement) != errSecSuccess)
            requirement = NULL;
        if (name != NULL && CFGetTypeID(name) == CFStringGetTypeID() && unique != NULL &&
            CFGetTypeID(unique) == CFDataGetTypeID() && team_read && requirement != NULL &&
            CFStringGetCString(name, identity->identifier, (CFIndex)sizeof identity->identifier,
                               kCFStringEncodingUTF8) &&
            CFStringGetCString(requirement, identity->requirement,
                               (CFIndex)sizeof identity->requirement, kCFStringEncodingUTF8)) {
            CFIndex length = CFDataGetLength(unique);
            const UInt8 *bytes = CFDataGetBytePtr(unique);
            if (identity->identifier[0] != '\0' && identity->requirement[0] != '\0' &&
                length > 0 && (size_t)length * 2 < sizeof identity->cdhash) {
                for (CFIndex i = 0; i < length; i++)
                    snprintf(identity->cdhash + 2 * i, 3, "%02x", bytes[i]);
                found = 1;
            }
        }
    }
    if (requirement != NULL) CFRelease(requirement);
    if (information != NULL) CFRelease(information);
    if (self != NULL) CFRelease(self);
    return found;
}
#define PROBE_IDENTITY code_identity
#endif

#ifndef PROBE_CAPTURE
#include <AudioToolbox/AudioToolbox.h>

struct capture {
    int running;
    long nonzero;
};

/* Count the buffer's frames with a nonzero sample (mono: one sample a frame)
 * and hand the buffer back to the queue. */
static void captured(void *data, AudioQueueRef queue, AudioQueueBufferRef buffer,
                     const AudioTimeStamp *start, UInt32 packets,
                     const AudioStreamPacketDescription *descriptions) {
    (void)start;
    (void)packets;
    (void)descriptions;
    struct capture *capture = data;
    const SInt16 *samples = buffer->mAudioData;
    UInt32 count = buffer->mAudioDataByteSize / sizeof *samples;
    for (UInt32 i = 0; i < count; i++)
        if (samples[i] != 0) capture->nonzero++;
    if (capture->running) AudioQueueEnqueueBuffer(queue, buffer, 0, NULL);
}

/* Open the default input for CAPTURE_SECONDS: the number of frames with a
 * nonzero sample, or -1 when the input cannot be opened or started. */
static long capture_nonzero_frames(void) {
    AudioStreamBasicDescription format;
    memset(&format, 0, sizeof format);
    format.mSampleRate = 16000;
    format.mFormatID = kAudioFormatLinearPCM;
    format.mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked;
    format.mBitsPerChannel = 16;
    format.mChannelsPerFrame = 1;
    format.mFramesPerPacket = 1;
    format.mBytesPerFrame = 2;
    format.mBytesPerPacket = 2;
    struct capture capture = {1, 0};
    AudioQueueRef queue = NULL;
    if (AudioQueueNewInput(&format, captured, &capture, CFRunLoopGetCurrent(),
                           kCFRunLoopDefaultMode, 0, &queue) != noErr)
        return -1;
    int ready = 1;
    for (int i = 0; i < 3 && ready; i++) {
        AudioQueueBufferRef buffer = NULL;
        ready = AudioQueueAllocateBuffer(queue, 3200, &buffer) == noErr &&
                AudioQueueEnqueueBuffer(queue, buffer, 0, NULL) == noErr;
    }
    long nonzero = -1;
    if (ready && AudioQueueStart(queue, NULL) == noErr) {
        CFAbsoluteTime end = CFAbsoluteTimeGetCurrent() + CAPTURE_SECONDS;
        for (CFTimeInterval left = CAPTURE_SECONDS; left > 0;
             left = end - CFAbsoluteTimeGetCurrent())
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, left, false);
        capture.running = 0;
        AudioQueueStop(queue, true);
        nonzero = capture.nonzero;
    }
    AudioQueueDispose(queue, true);
    return nonzero;
}
#define PROBE_CAPTURE capture_nonzero_frames
#endif

/* No I/O here: a write to a full stderr would block past the cap. */
static void watchdog(int signal_number) {
    (void)signal_number;
    _exit(EXIT_PROBE_WATCHDOG);
}

/* SIGALRM handled and unblocked, whatever this process inherited, then armed. */
static void arm_watchdog(void) {
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = watchdog;
    sigemptyset(&action.sa_mask);
    sigaction(SIGALRM, &action, NULL);
    sigset_t alarm_only;
    sigemptyset(&alarm_only);
    sigaddset(&alarm_only, SIGALRM);
    sigprocmask(SIG_UNBLOCK, &alarm_only, NULL);
    alarm(WATCHDOG_SECONDS);
}

static int grant_probe(uid_t uid, uid_t euid) {
    const struct probe_code *refused = probe_refusal(uid, euid);
    if (refused != NULL) {
        fprintf(stderr, "voice-launcher: %s\n", refused->code);
        return refused->status;
    }
    struct signing_identity identity;
    if (!PROBE_IDENTITY(&identity)) {
        fprintf(stderr, "voice-launcher: VOICE_LAUNCHER_PROBE_NO_IDENTITY\n");
        return EXIT_PROBE_NO_IDENTITY;
    }
    arm_watchdog();
    long nonzero = PROBE_CAPTURE();
    alarm(0);
    if (nonzero < 0) {
        fprintf(stderr, "voice-launcher: VOICE_LAUNCHER_PROBE_CAPTURE_FAILED\n");
        return EXIT_PROBE_CAPTURE_FAILED;
    }
    printf("nonzero_frames=%d\nidentifier=%s\ncdhash=%s\nteamid=%s\nrequirement=%s\n", nonzero > 0,
           identity.identifier, identity.cdhash, identity.teamid, identity.requirement);
    return fflush(stdout) == 0 ? 0 : 1;
}

int main(int argc, char **argv) {
    uid_t uid = getuid(), euid = geteuid();
    const char *refused = refusal(argc - 1, argv + 1, uid, euid);
    if (refused != NULL) {
        fprintf(stderr, "voice-launcher: %s\n", refused);
        return EXIT_REFUSED;
    }
    if (grant_probe_command(argc - 1, argv + 1)) return grant_probe(uid, euid);
    return run_child(COMMAND[0].text, argv + 1);
}
