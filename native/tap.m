// RoomSync Tap: captures the sound of one app (Spotify) with a Core Audio process tap and
// sends it to the RoomSync server on 127.0.0.1. Nothing is written to disk.
//
// Threads: main = NSApplication; ctl = serial queue that owns every Core Audio object;
// sender = the only thread that writes to the socket; reader = notices that the socket closed;
// IOProc = real-time, only touches the lock-free ring and atomics.
#import <AppKit/AppKit.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <mach/mach_time.h>
#include <math.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#pragma mark - Lock-free ring (one IOProc in, one sender out)

enum { kSlotFrames = 512, kSlots = 256, kPacketFrames = 2048 };

typedef struct {
    uint64_t first;
    uint32_t frames;
    uint32_t rate;
    int16_t pcm[kSlotFrames * 2];
} Slot;

static Slot gRing[kSlots];
static _Atomic uint32_t gHead, gTail;

static _Atomic uint32_t gPeakBits;      // float bits; largest |sample| since the last status
static _Atomic uint64_t gLoudCallbacks; // callbacks that held a non-zero sample
static _Atomic uint64_t gCallbacks;
static _Atomic uint64_t gDropped;       // samples lost because the ring was full
static _Atomic int gIOActive, gInIO;

// Written on ctl while the IOProc is stopped, otherwise used only by the IOProc.
static struct {
    uint32_t bufferIndex;
    uint32_t bufferCount; // buffers that belong to the tap
    uint32_t rate;
    bool first;
    double nextSampleTime;
    uint64_t next;        // running sample number, never goes back
    uint64_t endHost;     // host time at which sample `next` was due; 0 = never ran
} gIO;
static double gNsPerTick;

static inline int16_t toInt16(float x) {
    if (!(x == x)) return 0; // NaN
    float v = x * 32767.0f;
    if (v > 32767.0f) v = 32767.0f;
    if (v < -32768.0f) v = -32768.0f;
    return (int16_t)lrintf(v);
}

static OSStatus ioProc(AudioObjectID dev, const AudioTimeStamp *now, const AudioBufferList *in,
                       const AudioTimeStamp *inTime, AudioBufferList *out,
                       const AudioTimeStamp *outTime, void *client) {
    (void)dev; (void)now; (void)outTime; (void)client;
    atomic_store(&gInIO, 1);
    if (out)
        for (UInt32 i = 0; i < out->mNumberBuffers; i++)
            if (out->mBuffers[i].mData) memset(out->mBuffers[i].mData, 0, out->mBuffers[i].mDataByteSize);
    if (!atomic_load(&gIOActive) || !in || in->mNumberBuffers <= gIO.bufferIndex) goto done;

    const AudioBuffer *b = &in->mBuffers[gIO.bufferIndex];
    uint32_t ch = b->mNumberChannels;
    if (!b->mData || ch == 0) goto done;
    uint32_t frames = b->mDataByteSize / (uint32_t)(sizeof(float) * ch);
    if (frames == 0) goto done;
    const float *l = b->mData, *r = l;
    if (ch >= 2) {
        r = l + 1;
    } else if (gIO.bufferCount >= 2 && in->mNumberBuffers > gIO.bufferIndex + 1) {
        const AudioBuffer *b2 = &in->mBuffers[gIO.bufferIndex + 1];
        if (b2->mData && b2->mNumberChannels == 1 && b2->mDataByteSize >= b->mDataByteSize) r = b2->mData;
    }

    bool hostOk = inTime && (inTime->mFlags & kAudioTimeStampHostTimeValid);
    uint64_t host = hostOk ? inTime->mHostTime : mach_absolute_time();
    bool sampleOk = inTime && (inTime->mFlags & kAudioTimeStampSampleTimeValid);
    if (gIO.first) {
        // After a rebuild, count the samples that passed meanwhile, so the numbering follows real time.
        if (gIO.endHost && host > gIO.endHost)
            gIO.next += (uint64_t)((double)(host - gIO.endHost) * gNsPerTick * 1e-9 * gIO.rate + 0.5);
        gIO.first = false;
    } else if (sampleOk) {
        double lost = inTime->mSampleTime - gIO.nextSampleTime;
        if (lost > 0.5 && lost < 60.0 * gIO.rate) gIO.next += (uint64_t)(lost + 0.5);
    }
    if (sampleOk) gIO.nextSampleTime = inTime->mSampleTime + frames;
    gIO.endHost = host + (uint64_t)(frames * 1e9 / gIO.rate / gNsPerTick);

    float peak = 0;
    for (uint32_t done = 0; done < frames;) {
        uint32_t n = frames - done < kSlotFrames ? frames - done : kSlotFrames;
        uint32_t head = atomic_load_explicit(&gHead, memory_order_relaxed);
        bool room = head - atomic_load_explicit(&gTail, memory_order_acquire) < kSlots;
        Slot *s = &gRing[head % kSlots];
        for (uint32_t i = 0; i < n; i++) {
            float a = l[(done + i) * ch], c = r[(done + i) * ch];
            float aa = fabsf(a), ac = fabsf(c);
            if (aa > peak) peak = aa;
            if (ac > peak) peak = ac;
            if (room) {
                s->pcm[i * 2] = toInt16(a);
                s->pcm[i * 2 + 1] = toInt16(c);
            }
        }
        if (room) {
            s->first = gIO.next;
            s->frames = n;
            s->rate = gIO.rate;
            atomic_store_explicit(&gHead, head + 1, memory_order_release);
        } else {
            atomic_fetch_add_explicit(&gDropped, n, memory_order_relaxed);
        }
        gIO.next += n;
        done += n;
    }
    if (peak > 0) {
        atomic_fetch_add_explicit(&gLoudCallbacks, 1, memory_order_relaxed);
        float old;
        uint32_t bits = atomic_load_explicit(&gPeakBits, memory_order_relaxed);
        memcpy(&old, &bits, 4);
        if (peak > old) {
            memcpy(&bits, &peak, 4);
            atomic_store_explicit(&gPeakBits, bits, memory_order_relaxed);
        }
    }
    atomic_fetch_add_explicit(&gCallbacks, 1, memory_order_relaxed);
done:
    atomic_store(&gInIO, 0);
    return noErr;
}

#pragma mark - State shared by ctl and sender (never the IOProc)

static pthread_mutex_t gStateLock = PTHREAD_MUTEX_INITIALIZER;
static NSString *gState = @"starting", *gMessage = @"", *gWhy = @""; // gWhy: what made it build the last tap
static uint32_t gRate, gBuilds, gCount; // gCount: processes in the tap
static bool gMuted;
static uint32_t gStateVersion = 1;

static void setState(NSString *state, NSString *message, uint32_t rate) {
    pthread_mutex_lock(&gStateLock);
    if (![gState isEqualToString:state] || ![gMessage isEqualToString:message] || gRate != rate) {
        gState = state;
        gMessage = message;
        gRate = rate;
        gStateVersion++;
    }
    pthread_mutex_unlock(&gStateLock);
}

static NSString *errName(OSStatus e) {
    uint32_t be = CFSwapInt32HostToBig((uint32_t)e);
    const unsigned char *c = (const unsigned char *)&be;
    for (int i = 0; i < 4; i++)
        if (c[i] < 32 || c[i] > 126) return [NSString stringWithFormat:@"%d", (int)e];
    return [NSString stringWithFormat:@"'%c%c%c%c'", c[0], c[1], c[2], c[3]];
}

#pragma mark - Core Audio property helpers

static AudioObjectPropertyAddress addr(AudioObjectPropertySelector sel, AudioObjectPropertyScope scope) {
    return (AudioObjectPropertyAddress){sel, scope, kAudioObjectPropertyElementMain};
}

static bool getProp(AudioObjectID obj, AudioObjectPropertySelector sel, AudioObjectPropertyScope scope,
                    void *value, UInt32 size) {
    AudioObjectPropertyAddress a = addr(sel, scope);
    UInt32 got = size;
    return AudioObjectGetPropertyData(obj, &a, 0, NULL, &got, value) == noErr && got == size;
}

static NSString *getString(AudioObjectID obj, AudioObjectPropertySelector sel) {
    CFStringRef s = NULL;
    if (!getProp(obj, sel, kAudioObjectPropertyScopeGlobal, &s, sizeof s) || !s) return nil;
    return CFBridgingRelease(s);
}

static NSArray<NSNumber *> *getObjects(AudioObjectID obj, AudioObjectPropertySelector sel,
                                       AudioObjectPropertyScope scope) {
    AudioObjectPropertyAddress a = addr(sel, scope);
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(obj, &a, 0, NULL, &size) != noErr || size == 0) return @[];
    NSMutableData *d = [NSMutableData dataWithLength:size];
    if (AudioObjectGetPropertyData(obj, &a, 0, NULL, &size, d.mutableBytes) != noErr) return @[];
    NSMutableArray *out = [NSMutableArray array];
    const AudioObjectID *ids = d.bytes;
    for (UInt32 i = 0; i < size / sizeof(AudioObjectID); i++) [out addObject:@(ids[i])];
    return out;
}

static double nominalRate(AudioObjectID dev) {
    Float64 r = 0;
    return getProp(dev, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, &r, sizeof r) ? r : 0;
}

static AudioObjectID defaultOutput(void) {
    AudioObjectID d = kAudioObjectUnknown;
    getProp(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, &d, sizeof d);
    return d;
}

static NSUInteger streamCount(AudioObjectID dev, AudioObjectPropertyScope scope) {
    return getObjects(dev, kAudioDevicePropertyStreams, scope).count;
}

static NSArray<NSNumber *> *findProcesses(NSString *prefix) {
    NSMutableArray *out = [NSMutableArray array];
    NSString *dotted = [prefix stringByAppendingString:@"."];
    for (NSNumber *p in getObjects(kAudioObjectSystemObject, kAudioHardwarePropertyProcessObjectList, kAudioObjectPropertyScopeGlobal)) {
        NSString *bid = getString(p.unsignedIntValue, kAudioProcessPropertyBundleID);
        if ([bid isEqualToString:prefix] || [bid hasPrefix:dotted]) [out addObject:p];
    }
    return [out sortedArrayUsingSelector:@selector(compare:)];
}

static bool anyRunningOutput(NSArray<NSNumber *> *procs) {
    for (NSNumber *p in procs) {
        UInt32 on = 0;
        if (getProp(p.unsignedIntValue, kAudioProcessPropertyIsRunningOutput, kAudioObjectPropertyScopeGlobal, &on, sizeof on) && on) return true;
    }
    return false;
}

// The device that clocks the aggregate. Normally the default output. If that one also has inputs (AirPods,
// headsets) the built-in output is used: opening the inputs would ask for the microphone and would put
// AirPods in low-quality call mode. The tap follows the app, not the device, so nothing is lost.
static AudioObjectID clockDevice(AudioObjectID def) {
    if (streamCount(def, kAudioObjectPropertyScopeInput) == 0) return def;
    for (NSNumber *n in getObjects(kAudioObjectSystemObject, kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal)) {
        AudioObjectID d = n.unsignedIntValue;
        UInt32 transport = 0;
        if (getProp(d, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, &transport, sizeof transport) &&
            transport == kAudioDeviceTransportTypeBuiltIn && streamCount(d, kAudioObjectPropertyScopeOutput) > 0 &&
            streamCount(d, kAudioObjectPropertyScopeInput) == 0)
            return d;
    }
    return def;
}

#pragma mark - Tap + aggregate (ctl queue only)

static dispatch_queue_t gCtl;
static NSString *gPrefix;
static AudioObjectID gTap = kAudioObjectUnknown, gAgg = kAudioObjectUnknown;
static AudioObjectID gOld = kAudioObjectUnknown; // the tap of before a rebuild: it keeps the app silent until the new one runs
static AudioDeviceIOProcID gProcID;
static NSArray<NSNumber *> *gProcs;
static AudioObjectID gDefault, gClock;
static double gClockRate, gAggRate;
static bool gBuilt, gForce;
static double gBuiltAt, gRetryAt, gZeroSince, gNextZeroRebuild, gZeroBackoff = 10, gStallSince;
static int gFailures;
static uint64_t gSeenLoud, gSeenCallbacks;
static AudioObjectPropertyListenerBlock gRateListener;
static _Atomic int gExiting;

static double nowSec(void) { return (double)mach_absolute_time() * gNsPerTick * 1e-9; }
static void evaluate(void);

static void dropOld(void) {
    if (gOld != kAudioObjectUnknown) AudioHardwareDestroyProcessTap(gOld);
    gOld = kAudioObjectUnknown;
}

static void teardown(bool keepSilent) {
    atomic_store(&gIOActive, 0);
    AudioObjectPropertyAddress ra = addr(kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal);
    if (gRateListener && gClock) AudioObjectRemovePropertyListenerBlock(gClock, &ra, gCtl, gRateListener);
    gRateListener = nil;
    if (gAgg != kAudioObjectUnknown) {
        if (gProcID) {
            AudioDeviceStop(gAgg, gProcID);
            AudioDeviceDestroyIOProcID(gAgg, gProcID);
        }
        for (int i = 0; i < 200 && atomic_load(&gInIO); i++) usleep(1000);
        AudioHardwareDestroyAggregateDevice(gAgg);
    }
    gProcID = NULL;
    gAgg = kAudioObjectUnknown;
    if (!keepSilent || gTap != kAudioObjectUnknown) dropOld();
    if (keepSilent) gOld = gTap != kAudioObjectUnknown ? gTap : gOld;
    else if (gTap != kAudioObjectUnknown) AudioHardwareDestroyProcessTap(gTap);
    gTap = kAudioObjectUnknown;
    gBuilt = false;
}

static bool tapMuted(void) {
    CFTypeRef d = NULL;
    if (!getProp(gTap, kAudioTapPropertyDescription, kAudioObjectPropertyScopeGlobal, &d, sizeof d) || !d) return false;
    return ((CATapDescription *)CFBridgingRelease(d)).muteBehavior == CATapMuted;
}

// Returns nil on success, otherwise what went wrong. The caller tears down on failure.
static NSString *build(NSArray<NSNumber *> *procs, AudioObjectID def) {
    gDefault = def;
    gClock = clockDevice(def);
    gProcs = procs;
    NSString *uid = getString(gClock, kAudioDevicePropertyDeviceUID);
    if (!uid) return @"This Mac has no usable sound output.";

    CATapDescription *desc = [[CATapDescription alloc] initStereoMixdownOfProcesses:procs];
    desc.name = @"RoomSync";
    desc.UUID = [NSUUID UUID];
    desc.privateTap = YES;
    // Not CATapMutedWhenTapped: whenever nobody reads for a moment, the app would be heard next to its delayed copy.
    desc.muteBehavior = CATapMuted;
    OSStatus e = AudioHardwareCreateProcessTap(desc, &gTap);
    if (e != noErr || gTap == kAudioObjectUnknown) {
        gTap = kAudioObjectUnknown;
        return [NSString stringWithFormat:@"macOS refused the audio tap (%@).", errName(e)];
    }
    // Ask macOS what it made of it, and insist once.
    bool muted = tapMuted();
    if (!muted) {
        AudioObjectPropertyAddress ta = addr(kAudioTapPropertyDescription, kAudioObjectPropertyScopeGlobal);
        CFTypeRef d = (__bridge CFTypeRef)desc;
        AudioObjectSetPropertyData(gTap, &ta, 0, NULL, sizeof d, &d);
        muted = tapMuted();
    }
    pthread_mutex_lock(&gStateLock);
    gMuted = muted;
    gCount = (uint32_t)procs.count;
    pthread_mutex_unlock(&gStateLock);

    NSDictionary *agg = @{
        @kAudioAggregateDeviceNameKey : @"RoomSync Tap",
        @kAudioAggregateDeviceUIDKey : [@"local.roomsync.tap." stringByAppendingString:NSUUID.UUID.UUIDString],
        @kAudioAggregateDeviceMainSubDeviceKey : uid,
        @kAudioAggregateDeviceIsPrivateKey : @YES,
        @kAudioAggregateDeviceIsStackedKey : @NO,
        @kAudioAggregateDeviceTapAutoStartKey : @NO,
        @kAudioAggregateDeviceSubDeviceListKey : @[ @{@kAudioSubDeviceUIDKey : uid} ],
        @kAudioAggregateDeviceTapListKey : @[ @{
            @kAudioSubTapUIDKey : desc.UUID.UUIDString,
            @kAudioSubTapDriftCompensationKey : @YES,
            @kAudioSubTapDriftCompensationQualityKey : @(kAudioAggregateDriftCompensationHighQuality),
        } ],
    };
    e = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)agg, &gAgg);
    if (e != noErr || gAgg == kAudioObjectUnknown) {
        gAgg = kAudioObjectUnknown;
        return [NSString stringWithFormat:@"Could not create the capture device (%@).", errName(e)];
    }

    // The aggregate's streams can appear a moment after its creation. Sub-device inputs come first, taps last.
    NSUInteger clockInputs = streamCount(gClock, kAudioObjectPropertyScopeInput);
    NSArray<NSNumber *> *streams = @[];
    for (int i = 0; i < 100; i++) {
        streams = getObjects(gAgg, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput);
        if (streams.count > clockInputs) break;
        usleep(20000);
    }
    if (streams.count <= clockInputs) return @"The capture device has no tap stream.";
    NSUInteger index = clockInputs;

    AudioStreamBasicDescription f = {0};
    if (!getProp(streams[index].unsignedIntValue, kAudioStreamPropertyVirtualFormat, kAudioObjectPropertyScopeGlobal, &f, sizeof f) &&
        !getProp(gTap, kAudioTapPropertyFormat, kAudioObjectPropertyScopeGlobal, &f, sizeof f))
        return @"Could not read the format of the tap.";
    if (f.mFormatID != kAudioFormatLinearPCM || !(f.mFormatFlags & kAudioFormatFlagIsFloat) || f.mBitsPerChannel != 32 ||
        f.mChannelsPerFrame == 0 || f.mSampleRate < 8000 || f.mSampleRate > 384000)
        return [NSString stringWithFormat:@"Unexpected tap format (%@, %u bit, %.0f Hz).", errName((OSStatus)f.mFormatID),
                                          (unsigned)f.mBitsPerChannel, f.mSampleRate];

    gIO.bufferIndex = (uint32_t)index;
    gIO.bufferCount = (uint32_t)(streams.count - index);
    gIO.rate = (uint32_t)(f.mSampleRate + 0.5);
    gIO.first = true;

    e = AudioDeviceCreateIOProcID(gAgg, ioProc, NULL, &gProcID);
    if (e != noErr || !gProcID) return [NSString stringWithFormat:@"Could not read the capture device (%@).", errName(e)];

    if (clockInputs > 0) { // never open a microphone
        UInt32 size = (UInt32)(offsetof(AudioHardwareIOProcStreamUsage, mStreamIsOn) + sizeof(UInt32) * streams.count);
        NSMutableData *d = [NSMutableData dataWithLength:size];
        AudioHardwareIOProcStreamUsage *u = d.mutableBytes;
        u->mIOProc = (void *)gProcID;
        u->mNumberStreams = (UInt32)streams.count;
        for (NSUInteger i = index; i < streams.count; i++) u->mStreamIsOn[i] = 1;
        AudioObjectPropertyAddress a = addr(kAudioDevicePropertyIOProcStreamUsage, kAudioObjectPropertyScopeInput);
        e = AudioObjectSetPropertyData(gAgg, &a, 0, NULL, size, u);
        if (e != noErr) return [NSString stringWithFormat:@"This sound output has a microphone that cannot be left out (%@). Choose the Mac's own speakers.", errName(e)];
    }

    gRateListener = ^(UInt32 n, const AudioObjectPropertyAddress *a) { (void)n; (void)a; evaluate(); };
    AudioObjectPropertyAddress ra = addr(kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal);
    AudioObjectAddPropertyListenerBlock(gClock, &ra, gCtl, gRateListener);

    atomic_store(&gIOActive, 1);
    e = AudioDeviceStart(gAgg, gProcID); // the first time, macOS asks for permission here
    if (e != noErr) return [NSString stringWithFormat:@"Could not start the capture (%@).", errName(e)];
    gClockRate = nominalRate(gClock);
    gAggRate = nominalRate(gAgg);
    return nil;
}

static void rebuild(NSArray<NSNumber *> *procs, AudioObjectID def, NSString *why) {
    teardown(![why isEqualToString:@"no sound"] && ![why isEqualToString:@"sound service"]); // these need a clean start
    gForce = false;
    gZeroSince = gStallSince = 0;
    gSeenCallbacks = atomic_load(&gCallbacks);
    gSeenLoud = atomic_load(&gLoudCallbacks);
    if (![gState isEqualToString:@"capturing"]) setState(@"starting", @"If macOS asks about audio recording, click Allow.", 0);
    NSString *err = build(procs, def);
    gBuiltAt = nowSec();
    if (err) {
        teardown(false);
        gFailures++;
        gRetryAt = gBuiltAt + fmin(30, pow(2, gFailures));
        setState(@"error", err, 0);
        return;
    }
    dropOld();
    gBuilt = true;
    gFailures = 0;
    setState(@"capturing", @"", gIO.rate);
    pthread_mutex_lock(&gStateLock);
    gWhy = why;
    gBuilds++;
    gStateVersion++;
    pthread_mutex_unlock(&gStateLock);
}

static void evaluate(void) {
    if (atomic_load(&gExiting)) return;
    double t = nowSec();
    NSArray<NSNumber *> *procs = findProcesses(gPrefix);
    if (procs.count == 0) {
        teardown(false);
        gFailures = 0;
        gRetryAt = 0;
        setState(@"waiting", @"Waiting for the Spotify app to play something.", 0);
        return;
    }
    AudioObjectID def = defaultOutput();
    if (!gBuilt) {
        if (t >= gRetryAt || ![procs isEqualToArray:gProcs] || def != gDefault) rebuild(procs, def, gFailures ? @"again" : @"start");
        return;
    }
    if (t - gBuiltAt < 1) return; // let changes settle; the 1 s poll looks again

    NSString *change = gForce ? @"sound service" : ![procs isEqualToArray:gProcs] ? @"other processes" : def != gDefault ? @"other output"
                     : nominalRate(gClock) != gClockRate || nominalRate(gAgg) != gAggRate ? @"other rate" : nil;

    uint64_t calls = atomic_load(&gCallbacks), loud = atomic_load(&gLoudCallbacks);
    if (calls != gSeenCallbacks) gStallSince = 0;
    else if (!gStallSince) gStallSince = t;
    bool running = anyRunningOutput(procs);
    if (loud != gSeenLoud) {
        gZeroSince = 0;
        gZeroBackoff = 10;
    } else if (!running) {
        gZeroSince = 0;
    } else if (!gZeroSince) {
        gZeroSince = t;
    }
    gSeenCallbacks = calls;
    gSeenLoud = loud;

    // Known macOS fault: a tap can start to deliver only zeros. Only a complete rebuild helps.
    bool suspicious = (gZeroSince && t - gZeroSince >= 4) || (gStallSince && t - gStallSince >= 4);
    if (suspicious && t >= gNextZeroRebuild) {
        gNextZeroRebuild = t + gZeroBackoff;
        gZeroBackoff = fmin(300, gZeroBackoff * 2);
        change = @"no sound";
    }
    if (change) rebuild(procs, def, change);
}

static void quit(void) {
    if (atomic_exchange(&gExiting, 1)) return;
    dispatch_async(gCtl, ^{
        teardown(false);
        _exit(0);
    });
    // If Core Audio hangs, leave anyway: macOS then removes this process's tap, and Spotify is audible again.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ _exit(0); });
}

#pragma mark - Socket

static int gSock = -1;

static bool sendAll(const void *p, size_t n) {
    const char *c = p;
    while (n) {
        ssize_t k = send(gSock, c, n, 0);
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return false;
        c += k;
        n -= (size_t)k;
    }
    return true;
}

static bool sendJSON(NSDictionary *o) {
    NSData *j = [NSJSONSerialization dataWithJSONObject:o options:0 error:NULL];
    if (!j) return true;
    uint32_t len = CFSwapInt32HostToLittle((uint32_t)j.length + 1);
    NSMutableData *d = [NSMutableData dataWithBytes:&len length:4];
    uint8_t kind = 0;
    [d appendBytes:&kind length:1];
    [d appendData:j];
    return sendAll(d.bytes, d.length);
}

// Every supported Mac is little endian, so the numbers can be copied as they are.
static uint8_t gPacket[5 + 12 + kPacketFrames * 4];
static uint32_t gPktFrames, gPktRate;
static uint64_t gPktFirst;

static bool flushPacket(void) {
    if (!gPktFrames) return true;
    uint32_t len = 1 + 12 + gPktFrames * 4;
    double first = (double)gPktFirst;
    memcpy(gPacket, &len, 4);
    gPacket[4] = 1;
    memcpy(gPacket + 5, &first, 8);
    memcpy(gPacket + 13, &gPktRate, 4);
    gPktFrames = 0;
    return sendAll(gPacket, 4 + len);
}

static bool drainRing(void) {
    uint32_t tail = atomic_load_explicit(&gTail, memory_order_relaxed);
    while (tail != atomic_load_explicit(&gHead, memory_order_acquire)) {
        const Slot *s = &gRing[tail % kSlots];
        if (gPktFrames && (s->first != gPktFirst + gPktFrames || s->rate != gPktRate || gPktFrames + s->frames > kPacketFrames))
            if (!flushPacket()) return false;
        if (!gPktFrames) {
            gPktFirst = s->first;
            gPktRate = s->rate;
        }
        memcpy(gPacket + 17 + gPktFrames * 4, s->pcm, s->frames * 4);
        gPktFrames += s->frames;
        atomic_store_explicit(&gTail, ++tail, memory_order_release);
        if (gPktFrames >= gPktRate / 100 && !flushPacket()) return false;
    }
    return true;
}

static void *senderMain(void *arg) {
    (void)arg;
    pthread_setname_np("sender");
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
    double nextStatus = 0;
    uint32_t sentVersion = 0;
    bool ok = true;
    while (ok && !atomic_load(&gExiting)) {
        ok = drainRing();
        double t = nowSec();
        pthread_mutex_lock(&gStateLock);
        NSString *state = gState, *message = gMessage, *why = gWhy;
        uint32_t rate = gRate, version = gStateVersion, builds = gBuilds, count = gCount;
        bool muted = gMuted;
        pthread_mutex_unlock(&gStateLock);
        if (ok && (version != sentVersion || t >= nextStatus)) {
            @autoreleasepool {
                uint32_t bits = atomic_exchange(&gPeakBits, 0);
                float peak;
                memcpy(&peak, &bits, 4);
                if (!isfinite(peak)) peak = 1;
                ok = sendJSON(@{
                    @"state" : state, @"message" : message, @"peak" : @(peak), @"sampleRate" : @(rate),
                    @"dropped" : @(atomic_load(&gDropped)), @"pid" : @(getpid()),
                    @"builds" : @(builds), @"why" : why, @"processes" : @(count), @"muted" : @(muted)
                });
            }
            sentVersion = version;
            nextStatus = t + 1;
        }
        usleep(3000);
    }
    quit();
    return NULL;
}

static void *readerMain(void *arg) {
    (void)arg;
    char buf[256];
    for (;;) {
        ssize_t n = recv(gSock, buf, sizeof buf, 0);
        if (n > 0 || (n < 0 && errno == EINTR)) continue;
        break;
    }
    quit();
    return NULL;
}

static NSString *readToken(const char *path) {
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return nil;
    struct stat st;
    char buf[513];
    ssize_t n = -1;
    if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_uid == getuid() && (st.st_mode & 077) == 0)
        n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n <= 0) return nil;
    buf[n] = 0;
    return [@(buf) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static bool connectTo(int port) {
    gSock = socket(AF_INET, SOCK_STREAM, 0);
    if (gSock < 0) return false;
    int one = 1;
    setsockopt(gSock, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    setsockopt(gSock, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
    struct timeval tv = {.tv_sec = 2};
    setsockopt(gSock, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
    struct sockaddr_in a = {.sin_len = sizeof a, .sin_family = AF_INET, .sin_port = htons((uint16_t)port)};
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    return connect(gSock, (struct sockaddr *)&a, sizeof a) == 0;
}

#pragma mark - App

@interface TapDelegate : NSObject <NSApplicationDelegate>
@end
@implementation TapDelegate
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    (void)sender;
    quit(); // ends the process itself, after the tap is gone
    return NSTerminateCancel;
}
@end

int main(int argc, const char **argv) {
    @autoreleasepool {
        const char *tokenFile = NULL;
        int port = 0;
        gPrefix = @"com.spotify.client";
        for (int i = 1; i + 1 < argc; i++) {
            if (!strcmp(argv[i], "--port")) port = atoi(argv[++i]);
            else if (!strcmp(argv[i], "--token-file")) tokenFile = argv[++i];
            else if (!strcmp(argv[i], "--bundle-prefix")) gPrefix = @(argv[++i]);
        }
        NSString *token = tokenFile ? readToken(tokenFile) : nil;
        if (port < 1 || port > 65535 || !token.length || !gPrefix.length) {
            fprintf(stderr, "RoomSync Tap is started by RoomSync itself; start RoomSync instead.\n");
            return 2;
        }
        mach_timebase_info_data_t tb;
        mach_timebase_info(&tb);
        gNsPerTick = (double)tb.numer / tb.denom;
        signal(SIGPIPE, SIG_IGN);
        if (!connectTo(port) || !sendJSON(@{@"token" : token})) return 3;

        gCtl = dispatch_queue_create("local.roomsync.tap.ctl", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
        static dispatch_source_t sources[4];
        const int sigs[3] = {SIGTERM, SIGINT, SIGHUP};
        for (int i = 0; i < 3; i++) {
            signal(sigs[i], SIG_IGN);
            sources[i] = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, (uintptr_t)sigs[i], 0, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0));
            dispatch_source_set_event_handler(sources[i], ^{ quit(); });
            dispatch_resume(sources[i]);
        }
        // Without this, App Nap slows down the timers of a background app.
        static id<NSObject> activity __attribute__((used));
        activity = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical
                                                                reason:@"Live audio"];
        (void)activity;

        pthread_t th;
        if (pthread_create(&th, NULL, senderMain, NULL) || pthread_create(&th, NULL, readerMain, NULL)) return 4;

        const AudioObjectPropertySelector watch[] = {kAudioHardwarePropertyProcessObjectList, kAudioHardwarePropertyDefaultOutputDevice};
        for (int i = 0; i < 2; i++) {
            AudioObjectPropertyAddress a = addr(watch[i], kAudioObjectPropertyScopeGlobal);
            AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &a, gCtl, ^(UInt32 n, const AudioObjectPropertyAddress *x) {
                (void)n; (void)x;
                evaluate();
            });
        }
        AudioObjectPropertyAddress ra = addr(kAudioHardwarePropertyServiceRestarted, kAudioObjectPropertyScopeGlobal);
        AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &ra, gCtl, ^(UInt32 n, const AudioObjectPropertyAddress *x) {
            (void)n; (void)x;
            gForce = true;
            evaluate();
        });
        sources[3] = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, gCtl);
        dispatch_source_set_timer(sources[3], DISPATCH_TIME_NOW, NSEC_PER_SEC, 50 * NSEC_PER_MSEC);
        dispatch_source_set_event_handler(sources[3], ^{ @autoreleasepool { evaluate(); } });
        dispatch_resume(sources[3]);

        static TapDelegate *delegate;
        delegate = [TapDelegate new];
        NSApplication *app = NSApplication.sharedApplication;
        app.activationPolicy = NSApplicationActivationPolicyAccessory;
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
