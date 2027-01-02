/*
 * The calls of CoreAudio, AudioToolbox and the Objective-C runtime that
 * microphone.py makes, for voice-microphone-356.test.ts: the devices, the
 * permission and the sound are the test's. The system's headers check the types
 * of the CoreAudio and AudioToolbox functions. No audio device is touched.
 */
#include <AudioToolbox/AudioToolbox.h>
#include <CoreAudio/CoreAudio.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

/* ─── what the test sets and reads ─── */

int permission = 3, has_class = 1;
int asked;                 /* how often the permission was read */
char fails[64];            /* the AudioQueue calls that fail */
unsigned refuses_listener; /* the selector that takes no listener */
int starts_noisily;        /* each start changes the list of devices */
int untold;                /* no listener is called */
unsigned while_read;       /* the selector after whose next reading it changes */
int while_sized;           /* a device comes after the next question for the list's size */
int uses_another;          /* a queue names another device: 1 once it is started, 2 always */
int uid_size = sizeof(CFStringRef); /* what it says of the size of that name */
char notes[65536];         /* the AudioQueue calls, and what was wrong */

static void note(const char *what, const char *more) {
    pthread_mutex_lock(&lock);
    strlcat(notes, what, sizeof notes);
    strlcat(notes, more, sizeof notes);
    strlcat(notes, "\n", sizeof notes);
    pthread_mutex_unlock(&lock);
}

/* ─── devices ─── */

struct device {
    AudioObjectID id;
    char uid[1200], name[64];
    int uid_size; /* in bytes; -1: it cannot be read */
    UInt32 transport, streams, alive;
    Float64 rate;
    int mute; /* -1: it has none */
};
static struct device devices[8];
static UInt32 count;

struct listener {
    AudioObjectID object;
    AudioObjectPropertyAddress address;
    AudioObjectPropertyListenerProc call;
    void *client;
};
static struct listener listeners[16];

/* One call names two properties, as CoreAudio may: a name, and then what changed. */
static void tell(AudioObjectID object, UInt32 selector) {
    struct listener told[16];
    pthread_mutex_lock(&lock);
    memcpy(told, listeners, sizeof told);
    pthread_mutex_unlock(&lock);
    for (int i = 0; i < 16; i++)
        if (!untold && told[i].call != NULL && told[i].object == object && told[i].address.mSelector == selector) {
            AudioObjectPropertyAddress both[2] = {told[i].address, told[i].address};
            both[0].mSelector = kAudioObjectPropertyName;
            told[i].call(object, 2, both, told[i].client);
        }
}

static struct device *find(AudioObjectID id) {
    for (UInt32 i = 0; i < count; i++)
        if (devices[i].id == id) return &devices[i];
    return NULL;
}

void plug(unsigned id, const char *uid, int size, const char *name, unsigned transport,
          double rate, unsigned streams, int mute) {
    pthread_mutex_lock(&lock);
    struct device *device = &devices[count++];
    memset(device, 0, sizeof *device);
    device->id = id;
    if (size > 0) memcpy(device->uid, uid, (size_t)size);
    device->uid_size = size;
    strlcpy(device->name, name, sizeof device->name);
    device->transport = transport;
    device->rate = rate;
    device->streams = streams;
    device->alive = 1;
    device->mute = mute;
    pthread_mutex_unlock(&lock);
    tell(kAudioObjectSystemObject, kAudioHardwarePropertyDevices);
}

void unplug(unsigned id) {
    pthread_mutex_lock(&lock);
    struct device *device = find(id);
    if (device != NULL) *device = devices[--count];
    pthread_mutex_unlock(&lock);
    tell(kAudioObjectSystemObject, kAudioHardwarePropertyDevices);
}

#define SET(field, value, selector)                                                                \
    do {                                                                                           \
        pthread_mutex_lock(&lock);                                                                 \
        find(id)->field = value;                                                                   \
        pthread_mutex_unlock(&lock);                                                               \
        tell(id, selector);                                                                        \
    } while (0)

void set_mute(unsigned id, int mute) { SET(mute, mute, kAudioDevicePropertyMute); }

void set_alive(unsigned id, unsigned alive) { SET(alive, alive, kAudioDevicePropertyDeviceIsAlive); }

void set_rate(unsigned id, double rate) { SET(rate, rate, kAudioDevicePropertyNominalSampleRate); }

void set_streams(unsigned id, unsigned streams) { SET(streams, streams, kAudioDevicePropertyStreams); }

int listening(unsigned id) {
    int found = 0;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < 16; i++) found += listeners[i].call != NULL && listeners[i].object == id;
    pthread_mutex_unlock(&lock);
    return found;
}

/* The size and, unless it is NULL, the value of a property. As in CoreAudio, *size is
 * the room for the value first: of the list it gives what fits. */
static OSStatus property(AudioObjectID object, const AudioObjectPropertyAddress *address,
                         UInt32 *size, void *into) {
    struct device *device = find(object);
    int input = address->mScope == kAudioObjectPropertyScopeInput;
    if (address->mElement != kAudioObjectPropertyElementMain) return kAudioHardwareUnknownPropertyError;
    if (object == kAudioObjectSystemObject && address->mSelector == kAudioHardwarePropertyDevices) {
        UInt32 fit = into == NULL ? count : *size / sizeof(AudioObjectID);
        if (fit > count) fit = count;
        for (UInt32 i = 0; into != NULL && i < fit; i++) ((AudioObjectID *)into)[i] = devices[i].id;
        *size = fit * sizeof(AudioObjectID);
        return noErr;
    }
    if (device == NULL) return kAudioHardwareBadObjectError;
    const void *value = NULL;
    CFStringRef string = NULL;
    UInt32 needs;
    switch (address->mSelector) {
    case kAudioDevicePropertyDeviceUID:
    case kAudioObjectPropertyName:
        if (address->mSelector == kAudioDevicePropertyDeviceUID && device->uid_size < 0)
            return kAudioHardwareUnspecifiedError;
        needs = sizeof string, value = &string;
        break;
    case kAudioDevicePropertyTransportType:
        needs = sizeof device->transport, value = &device->transport;
        break;
    case kAudioDevicePropertyDeviceIsAlive:
        needs = sizeof device->alive, value = &device->alive;
        break;
    case kAudioDevicePropertyNominalSampleRate:
        needs = sizeof device->rate, value = &device->rate;
        break;
    case kAudioDevicePropertyStreams: /* a speaker's streams are not in the input scope */
        if (into != NULL) return kAudioHardwareUnspecifiedError; /* nobody asks for them */
        *size = input ? device->streams * sizeof(AudioObjectID) : sizeof(AudioObjectID);
        return noErr;
    case kAudioDevicePropertyMute: /* it has none for its output */
        if (!input || device->mute < 0) return kAudioHardwareUnknownPropertyError;
        needs = sizeof device->mute, value = &device->mute;
        break;
    default:
        return kAudioHardwareUnknownPropertyError;
    }
    if (into != NULL) {
        if (*size < needs) return kAudioHardwareBadPropertySizeError;
        if (value == &string)
            string = address->mSelector == kAudioObjectPropertyName
                         ? CFStringCreateWithCString(NULL, device->name, kCFStringEncodingUTF8)
                         : CFStringCreateWithBytes(NULL, (const UInt8 *)device->uid, device->uid_size,
                                                   kCFStringEncodingUTF8, false);
        memcpy(into, value, needs);
    }
    *size = needs;
    return noErr;
}

OSStatus AudioObjectGetPropertyDataSize(AudioObjectID object,
                                        const AudioObjectPropertyAddress *address, UInt32 more,
                                        const void *qualifier, UInt32 *size) {
    pthread_mutex_lock(&lock);
    OSStatus status = property(object, address, size, NULL);
    pthread_mutex_unlock(&lock);
    if (while_sized && object == kAudioObjectSystemObject) {
        while_sized = 0;
        plug(7, "the uid", 7, "", 'usb ', 48000, 1, 0);
    }
    return status;
}

OSStatus AudioObjectGetPropertyData(AudioObjectID object, const AudioObjectPropertyAddress *address,
                                    UInt32 more, const void *qualifier, UInt32 *size, void *data) {
    pthread_mutex_lock(&lock);
    OSStatus status = property(object, address, size, data);
    int changes = while_read == address->mSelector;
    pthread_mutex_unlock(&lock);
    if (changes) {
        while_read = 0;
        if (object == kAudioObjectSystemObject) plug(7, "the uid", 7, "", 'usb ', 48000, 1, 0);
        else if (address->mSelector == kAudioDevicePropertyDeviceIsAlive) set_alive(object, 0);
        else set_mute(object, 1);
    }
    return status;
}

OSStatus AudioObjectAddPropertyListener(AudioObjectID object,
                                        const AudioObjectPropertyAddress *address,
                                        AudioObjectPropertyListenerProc call, void *client) {
    if (address->mSelector == refuses_listener) return kAudioHardwareUnspecifiedError;
    pthread_mutex_lock(&lock);
    int at = 0;
    while (at < 15 && listeners[at].call != NULL) at++;
    listeners[at] = (struct listener){object, *address, call, client};
    pthread_mutex_unlock(&lock);
    return noErr;
}

OSStatus AudioObjectRemovePropertyListener(AudioObjectID object,
                                           const AudioObjectPropertyAddress *address,
                                           AudioObjectPropertyListenerProc call, void *client) {
    pthread_mutex_lock(&lock);
    for (int i = 0; i < 16; i++)
        if (listeners[i].object == object && listeners[i].call == call &&
            memcmp(&listeners[i].address, address, sizeof *address) == 0)
            memset(&listeners[i], 0, sizeof listeners[i]);
    pthread_mutex_unlock(&lock);
    return noErr;
}

/* ─── the audio queue: one at a time, each with its own address ─── */

static AudioQueueInputCallback callback;
static void *callback_data;
static char queue_uid[128];
static AudioQueueBufferRef buffers[32];
static int empty, runs; /* empty: the buffers that wait to be filled */
static char queues[1024];
static int made;
#define QUEUE ((AudioQueueRef)&queues[made])
#define STEP(more)                                                                                 \
    do {                                                                                           \
        note(__func__ + strlen("AudioQueue"), more);                                               \
        if (strstr(fails, __func__) != NULL) return -1;                                            \
    } while (0)

/* Fills the next buffer with the test's sound. 0: no queue runs, or none waits. */
int deliver(const void *sound, unsigned size) {
    pthread_mutex_lock(&lock);
    AudioQueueBufferRef buffer = runs && empty > 0 ? buffers[0] : NULL;
    if (buffer != NULL) memmove(buffers, buffers + 1, (size_t)--empty * sizeof *buffers);
    pthread_mutex_unlock(&lock);
    if (buffer == NULL) return 0;
    memcpy(buffer->mAudioData, sound, size);
    buffer->mAudioDataByteSize = size;
    AudioTimeStamp start = {0};
    callback(callback_data, QUEUE, buffer, &start, size / 2, NULL);
    return 1;
}

/* A buffer of the queue before this one comes late. Gives its first byte after that. */
int deliver_late(const void *sound, unsigned size) {
    AudioQueueRef before = (AudioQueueRef)&queues[made - 1];
    AudioQueueBufferRef buffer;
    AudioTimeStamp start = {0};
    AudioQueueAllocateBuffer(before, 1920, &buffer);
    memcpy(buffer->mAudioData, sound, size);
    buffer->mAudioDataByteSize = size;
    callback(callback_data, before, buffer, &start, size / 2, NULL);
    return *(char *)buffer->mAudioData;
}

OSStatus AudioQueueNewInput(const AudioStreamBasicDescription *f, AudioQueueInputCallback call,
                            void *client, CFRunLoopRef loop, CFStringRef mode, UInt32 flags,
                            AudioQueueRef *queue) {
    char format[128];
    snprintf(format, sizeof format, " %g %s%u %u %u %u %u%s", f->mSampleRate,
             f->mFormatID == kAudioFormatLinearPCM &&
                     f->mFormatFlags ==
                         (kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked)
                 ? "signed"
                 : "other",
             f->mBitsPerChannel, f->mChannelsPerFrame, f->mBytesPerFrame, f->mBytesPerPacket,
             f->mFramesPerPacket, loop == NULL && flags == 0 ? "" : " a run loop");
    STEP(format);
    callback = call;
    callback_data = client;
    strlcpy(queue_uid, "the default device", sizeof queue_uid);
    empty = 0;
    made++;
    *queue = QUEUE;
    return noErr;
}

OSStatus AudioQueueSetProperty(AudioQueueRef queue, AudioQueuePropertyID which, const void *data,
                               UInt32 size) {
    char more[160] = " ";
    if (which != kAudioQueueProperty_CurrentDevice) return kAudioQueueErr_InvalidProperty;
    if (size != sizeof(CFStringRef)) return kAudioQueueErr_InvalidPropertySize;
    CFStringGetCString(*(const CFStringRef *)data, more + 1, 128, kCFStringEncodingUTF8);
    STEP(more);
    strlcpy(queue_uid, more + 1, sizeof queue_uid);
    return noErr;
}

OSStatus AudioQueueGetProperty(AudioQueueRef queue, AudioQueuePropertyID which, void *data,
                               UInt32 *size) {
    if (which != kAudioQueueProperty_CurrentDevice) return kAudioQueueErr_InvalidProperty;
    if (*size < sizeof(CFStringRef)) return kAudioQueueErr_InvalidPropertySize;
    STEP("");
    *(CFStringRef *)data = CFStringCreateWithCString(
        NULL, uses_another > !runs ? "the default device" : queue_uid, kCFStringEncodingUTF8);
    *size = (UInt32)uid_size;
    return noErr;
}

OSStatus AudioQueueAllocateBuffer(AudioQueueRef queue, UInt32 size, AudioQueueBufferRef *buffer) {
    if (strstr(fails, __func__) != NULL) return -1;
    AudioQueueBuffer made = {size, calloc(1, size), 0, NULL, 0, NULL, 0};
    *buffer = malloc(sizeof made);
    memcpy(*buffer, &made, sizeof made);
    return noErr;
}

OSStatus AudioQueueEnqueueBuffer(AudioQueueRef queue, AudioQueueBufferRef buffer, UInt32 more,
                                 const AudioStreamPacketDescription *descriptions) {
    if (strstr(fails, __func__) != NULL || queue != QUEUE) return -1;
    const char *sound = buffer->mAudioData;
    for (UInt32 i = 0; i < buffer->mAudioDataBytesCapacity; i++)
        if (sound[i] != 0) {
            note("a buffer was not overwritten", "");
            break;
        }
    pthread_mutex_lock(&lock);
    buffers[empty++] = buffer;
    pthread_mutex_unlock(&lock);
    return noErr;
}

OSStatus AudioQueueStart(AudioQueueRef queue, const AudioTimeStamp *start) {
    char more[64];
    snprintf(more, sizeof more, " %d of %u", empty, buffers[0]->mAudioDataBytesCapacity);
    STEP(more);
    runs = 1;
    deliver("sound of the first moment", 24);
    if (starts_noisily) tell(kAudioObjectSystemObject, kAudioHardwarePropertyDevices);
    return noErr;
}

/* It hands over two buffers with a part of their sound; the second says it has none.
 * One that fails does nothing: the queue runs on. */
OSStatus AudioQueueStop(AudioQueueRef queue, Boolean now) {
    STEP(now ? " now" : " later");
    int waited = empty;
    for (int i = 0; runs && i < 2; i++) {
        AudioQueueBufferRef buffer = buffers[i];
        memset(buffer->mAudioData, 1, 20);
        buffer->mAudioDataByteSize = i == 0 ? 20 : 0;
        AudioTimeStamp start = {0};
        callback(callback_data, queue, buffer, &start, 10, NULL);
        if (empty != waited) note("a buffer was given to a stream that stops", "");
        if (*(char *)buffer->mAudioData != 0) note("a buffer was not overwritten", "");
    }
    runs = 0;
    return noErr;
}

OSStatus AudioQueueDispose(AudioQueueRef queue, Boolean now) {
    STEP(now ? " now" : " later");
    runs = 0;
    return noErr;
}

/* ─── the permission ─── */

void *objc_getClass(const char *name) {
    return has_class && strcmp(name, "AVCaptureDevice") == 0 ? &has_class : NULL;
}

void *sel_registerName(const char *name) {
    return strcmp(name, "authorizationStatusForMediaType:") == 0 ? &permission : NULL;
}

long objc_msgSend(void *class, void *selector, CFStringRef kind) {
    int right = class == &has_class && selector == &permission &&
                CFStringCompare(kind, CFSTR("soun"), 0) == kCFCompareEqualTo;
    asked++;
    if (!right) note("another question than the permission for sound", "");
    return permission;
}
