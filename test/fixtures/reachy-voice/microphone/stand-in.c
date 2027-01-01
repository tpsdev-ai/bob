/*
 * The calls of CoreAudio, AudioToolbox and the Objective-C runtime that
 * microphone.py makes, for voice-microphone-356.test.ts: the devices, the
 * permission and the sound are the test's. The system's headers check the
 * functions' types. No audio device is touched.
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
char fails[64];            /* the AudioQueue call that fails */
unsigned refuses_listener; /* the selector that takes no listener */
int starts_noisily;        /* each start changes the list of devices */
unsigned while_read;       /* the selector after whose next reading it changes */
int uses_another;          /* a started queue names another device */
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
    char uid[128], name[64];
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

static void tell(AudioObjectID object, UInt32 selector) {
    struct listener told[16];
    pthread_mutex_lock(&lock);
    memcpy(told, listeners, sizeof told);
    pthread_mutex_unlock(&lock);
    for (int i = 0; i < 16; i++)
        if (told[i].call != NULL && told[i].object == object && told[i].address.mSelector == selector)
            told[i].call(object, 1, &told[i].address, told[i].client);
}

static struct device *find(AudioObjectID id) {
    for (UInt32 i = 0; i < count; i++)
        if (devices[i].id == id) return &devices[i];
    return NULL;
}

void plug(unsigned id, const char *uid, const char *name, unsigned transport, double rate,
          unsigned streams, int mute) {
    pthread_mutex_lock(&lock);
    struct device *device = &devices[count++];
    memset(device, 0, sizeof *device);
    device->id = id;
    strlcpy(device->uid, uid, sizeof device->uid);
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

void set_mute(unsigned id, int mute) {
    find(id)->mute = mute;
    tell(id, kAudioDevicePropertyMute);
}

void die(unsigned id) {
    find(id)->alive = 0;
    tell(id, kAudioDevicePropertyDeviceIsAlive);
}

int listening(unsigned id) {
    int found = 0;
    for (int i = 0; i < 16; i++) found += listeners[i].call != NULL && listeners[i].object == id;
    return found;
}

/* The size and, unless it is NULL, the value of a property. */
static OSStatus property(AudioObjectID object, const AudioObjectPropertyAddress *address,
                         UInt32 *size, void *into) {
    struct device *device = find(object);
    int input = address->mScope == kAudioObjectPropertyScopeInput;
    if (address->mElement != kAudioObjectPropertyElementMain) return kAudioHardwareUnknownPropertyError;
    if (object == kAudioObjectSystemObject && address->mSelector == kAudioHardwarePropertyDevices) {
        *size = count * sizeof(AudioObjectID);
        for (UInt32 i = 0; into != NULL && i < count; i++) ((AudioObjectID *)into)[i] = devices[i].id;
        return noErr;
    }
    if (device == NULL) return kAudioHardwareBadObjectError;
    const void *value = NULL;
    CFStringRef string = NULL;
    switch (address->mSelector) {
    case kAudioDevicePropertyDeviceUID:
    case kAudioObjectPropertyName:
        *size = sizeof string;
        string = CFStringCreateWithCString(
            NULL, address->mSelector == kAudioObjectPropertyName ? device->name : device->uid,
            kCFStringEncodingUTF8);
        value = &string;
        break;
    case kAudioDevicePropertyTransportType:
        *size = sizeof device->transport, value = &device->transport;
        break;
    case kAudioDevicePropertyDeviceIsAlive:
        *size = sizeof device->alive, value = &device->alive;
        break;
    case kAudioDevicePropertyNominalSampleRate:
        *size = sizeof device->rate, value = &device->rate;
        break;
    case kAudioDevicePropertyStreams: /* a speaker's streams are not in the input scope */
        *size = input ? device->streams * sizeof(AudioObjectID) : sizeof(AudioObjectID);
        return noErr;
    case kAudioDevicePropertyMute: /* and its mute is always off */
        if (!input) return kAudioHardwareUnknownPropertyError;
        if (device->mute < 0) return kAudioHardwareUnknownPropertyError;
        *size = sizeof device->mute, value = &device->mute;
        break;
    default:
        return kAudioHardwareUnknownPropertyError;
    }
    if (into != NULL) memcpy(into, value, *size);
    return noErr;
}

OSStatus AudioObjectGetPropertyDataSize(AudioObjectID object,
                                        const AudioObjectPropertyAddress *address, UInt32 more,
                                        const void *qualifier, UInt32 *size) {
    pthread_mutex_lock(&lock);
    OSStatus status = property(object, address, size, NULL);
    pthread_mutex_unlock(&lock);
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
        if (object == kAudioObjectSystemObject) plug(7, "the uid", "", 'usb ', 48000, 1, 0);
        else if (address->mSelector == kAudioDevicePropertyDeviceIsAlive) die(object);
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

/* ─── the one audio queue ─── */

static AudioQueueInputCallback callback;
static void *callback_data;
static char queue_uid[128];
static AudioQueueBufferRef buffers[32];
static int empty, runs; /* empty: the buffers that wait to be filled */
#define QUEUE ((AudioQueueRef)&callback)
#define STEP(more)                                                                                 \
    do {                                                                                           \
        note(__func__ + strlen("AudioQueue"), more);                                               \
        if (strcmp(fails, __func__) == 0) return -1;                                               \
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
    *queue = QUEUE;
    return noErr;
}

OSStatus AudioQueueSetProperty(AudioQueueRef queue, AudioQueuePropertyID which, const void *data,
                               UInt32 size) {
    char more[160] = " ";
    if (which == kAudioQueueProperty_CurrentDevice && size == sizeof(CFStringRef))
        CFStringGetCString(*(const CFStringRef *)data, more + 1, 128, kCFStringEncodingUTF8);
    STEP(more);
    strlcpy(queue_uid, more + 1, sizeof queue_uid);
    return noErr;
}

OSStatus AudioQueueGetProperty(AudioQueueRef queue, AudioQueuePropertyID which, void *data,
                               UInt32 *size) {
    STEP("");
    *(CFStringRef *)data = CFStringCreateWithCString(
        NULL, uses_another ? "the default device" : queue_uid, kCFStringEncodingUTF8);
    return noErr;
}

OSStatus AudioQueueAllocateBuffer(AudioQueueRef queue, UInt32 size, AudioQueueBufferRef *buffer) {
    if (strcmp(fails, __func__) == 0) return -1;
    AudioQueueBuffer made = {size, calloc(1, size), 0, NULL, 0, NULL, 0};
    *buffer = malloc(sizeof made);
    memcpy(*buffer, &made, sizeof made);
    return noErr;
}

OSStatus AudioQueueEnqueueBuffer(AudioQueueRef queue, AudioQueueBufferRef buffer, UInt32 more,
                                 const AudioStreamPacketDescription *descriptions) {
    if (strcmp(fails, __func__) == 0) return -1;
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
    if (starts_noisily) tell(kAudioObjectSystemObject, kAudioHardwarePropertyDevices);
    return noErr;
}

/* It hands over two buffers with a part of their sound; the second says it has none. */
OSStatus AudioQueueStop(AudioQueueRef queue, Boolean now) {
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
    STEP(now ? " now" : " later");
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
    int asked = class == &has_class && selector == &permission &&
                CFStringCompare(kind, CFSTR("soun"), 0) == kCFCompareEqualTo;
    if (!asked) note("another question than the permission for sound", "");
    return permission;
}
