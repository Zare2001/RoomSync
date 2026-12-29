#import "RSSource.h"
#import "RSCaptureSignals.h"
#import "RSLog.h"
#import "RSSourceCore.h"
#import <AVFAudio/AVFAudio.h>
#import <AudioToolbox/AudioToolbox.h>
#import <mach/mach.h>
#import <stdatomic.h>

// Everything that can be tested without an iPhone is in RSSourceCore.c. This file only opens Apple's sound buffers.
// The buffers hold the finished mix of all apps. That includes this app's own sound: the silence that keeps it alive adds
// nothing, and the page plays nothing while this iPhone is the source.

static const double kPatience = 10; // seconds without a connection
enum { kMaxBuffers = 8 };           // of planar sound; more than two are not looked at
static const int kReportSeconds = 3;
static const long kLogBytes = 200 * 1024, kOldLogBytes = 64 * 1024; // of this run, and of the one before

static double uptime(void) { return NSProcessInfo.processInfo.systemUptime; }

/// What iOS counts against the 50 MB that a broadcast extension may use.
static double megabytes(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return 0;
    return round((double)info.phys_footprint / 1048576 * 10) / 10;
}

/// What the core's thread holds on to. It must not touch the source itself, which may be on its way out at that moment.
@interface RSSourceLink : NSObject
@property (atomic, weak) RSSource *source;
@end
@implementation RSSourceLink
@end

@implementation RSSource {
    RSSourceLink *_link;
    NSLock *_lock; // `stop` must not pull the core away from under `append:`
    RSCore *_core;
    BOOL _started;
    AudioStreamBasicDescription _last; // to write a change into the log
    NSMutableData *_copy;              // of the bytes, when they have to be fetched by hand

    // Counted on whatever queue the buffers come
    atomic_uint _video, _app, _microphone, _unknown, _rejected, _byHand, _madeReady;
    atomic_int _openStatus; // the first error of Apple's own way to open a buffer
    _Atomic(double) _lastApp;

    dispatch_queue_t _reports; // everything below
    dispatch_source_t _timer;
    NSString *_format, *_reason, *_group;
    BOOL _formatIsBad, _ending;
    FILE *_file;
    int _lines;
}

static RSTextKind onText(void *context, const char *bytes, size_t length) {
    (void)context;
    @autoreleasepool {
        NSDictionary *m = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes length:length] options:0 error:nil];
        id type = [m isKindOfClass:NSDictionary.class] ? m[@"t"] : nil;
        if ([type isEqual:@"sourceOk"]) return RSTextOk;
        return [type isEqual:@"sourceStop"] ? RSTextStop : RSTextOther;
    }
}

static void onState(void *context, RSCoreState state, const char *text, size_t length) {
    @autoreleasepool {
        // The core never outlives the link: `stop` and `dealloc` wait for its thread.
        RSSourceLink *link = (__bridge RSSourceLink *)context;
        NSString *message = nil;
        if (state == RSCoreRefused || state == RSCoreLost) {
            NSDictionary *m = text ? [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:text length:length] options:0 error:nil] : nil;
            id said = [m isKindOfClass:NSDictionary.class] ? m[@"message"] : nil;
            if ([said isKindOfClass:NSString.class] && [said length]) message = [said length] > 300 ? [said substringToIndex:300] : said;
            else message = state == RSCoreRefused ? @"RoomSync ended it." : @"RoomSync was not reachable. Open the RoomSync app, join the room, and start it there.";
        }
        RSLog("Source: state %d, %{public}@", (int)state, message ?: @"-");
        dispatch_async(dispatch_get_main_queue(), ^{
            RSSource *me = link.source;
            if (!me) return;
            [me log:[NSString stringWithFormat:@"%@ %@", state == RSCoreConnecting ? @"connecting" : state == RSCoreSending ? @"the server takes the sound" : @"over:", message ?: @""]];
            if (!me.onState) return;
            me.onState(state == RSCoreConnecting ? RSSourceConnecting : state == RSCoreSending ? RSSourceSending : RSSourceEnded, message);
        });
    }
}

- (instancetype)init {
    if ((self = [super init])) {
        _lock = [NSLock new];
        _link = [RSSourceLink new];
        _link.source = self;
        _reports = dispatch_queue_create("roomsync.source.reports", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

- (void)start {
    [_lock lock];
    if (!_started) {
        _started = YES;
        RSCoreHooks hooks = {.context = (__bridge void *)_link, .text = onText, .state = onState};
        _core = RSCoreStart(hooks, RSSourceFirstPort, RSSourcePorts, kPatience);
        if (!_core) {
            RSLogError("Source: could not start");
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self.onState) self.onState(RSSourceEnded, @"This iPhone has no memory left for it. Close some apps and try again.");
            });
        }
    }
    [_lock unlock];
    __weak RSSource *weakSelf = self;
    dispatch_async(_reports, ^{ [weakSelf openLog]; });
    _timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _reports);
    dispatch_source_set_timer(_timer, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), kReportSeconds * NSEC_PER_SEC, NSEC_PER_SEC / 10);
    dispatch_source_set_event_handler(_timer, ^{ [weakSelf report]; });
    dispatch_resume(_timer);
}

- (void)stop {
    self.onState = nil;
    if (_timer) dispatch_source_cancel(_timer);
    dispatch_sync(_reports, ^{
        self->_ending = YES;
        [self report];
        [self write:@"stopped"];
    });
    [self endCore];
}

- (void)endCore {
    [_lock lock];
    RSCore *core = _core;
    _core = NULL;
    _started = YES; // not again
    if (core) {
        RSCoreCounts n = RSCoreCount(core);
        RSLog("Source: stops after %llu frames, %llu dropped, %llu connections", n.sent, n.dropped, n.connections);
        RSCoreStop(core);
    }
    [_lock unlock];
}

- (void)dealloc {
    if (_timer) dispatch_source_cancel(_timer);
    [self endCore];
    if (_file) fclose(_file);
}

#pragma mark What came, and what became of it

- (void)count:(RSUnused)kind { atomic_fetch_add(kind == RSUnusedVideo ? &_video : kind == RSUnusedMicrophone ? &_microphone : &_unknown, 1u); }

- (void)log:(NSString *)line {
    __weak RSSource *weakSelf = self;
    dispatch_async(_reports, ^{ [weakSelf write:line]; });
}

/// The run before this one stays in the file, for when the person tries again before anybody has looked.
- (void)openLog {
    NSString *folder = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES).firstObject;
    if (!_logName || !folder) return;
    [NSFileManager.defaultManager createDirectoryAtPath:folder withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *path = [folder stringByAppendingPathComponent:_logName];
    NSData *all = [NSData dataWithContentsOfFile:path], *mark = [NSData dataWithBytes:"=== " length:4], *old = nil;
    NSRange last = all ? [all rangeOfData:mark options:NSDataSearchBackwards range:NSMakeRange(0, all.length)] : NSMakeRange(NSNotFound, 0);
    if (last.location != NSNotFound) old = [all subdataWithRange:NSMakeRange(last.location, MIN(all.length - last.location, (NSUInteger)kOldLogBytes))];
    [old ?: [NSData data] writeToFile:path atomically:YES];
    _file = fopen(path.fileSystemRepresentation, "a");
    NSProcessInfo *p = NSProcessInfo.processInfo;
    [self write:[NSString stringWithFormat:@"\n=== %@, iOS %@, RoomSync %@", NSDate.date, p.operatingSystemVersionString, NSBundle.mainBundle.infoDictionary[@"CFBundleVersion"]]];
}

- (void)write:(NSString *)line {
    if (!_file || ftell(_file) > kOldLogBytes + kLogBytes) return;
    char clock[16] = "";
    time_t t = time(NULL);
    struct tm at;
    if (localtime_r(&t, &at)) strftime(clock, sizeof clock, "%H:%M:%S", &at);
    if ([line hasPrefix:@"\n"]) fprintf(_file, "%s\n", line.UTF8String); else fprintf(_file, "%s %s\n", clock, line.UTF8String);
    fflush(_file);
}

/// Where this iPhone's sound goes, as far as one process may know: explains a silence that is not RoomSync's fault.
/// `alone` = an app that does not mix with others plays, which is what a music app does. NO while a song seems to play
/// means that it plays somewhere else, on another device of the same account for example.
- (NSString *)surroundings {
    if (_ending) return @"ending"; // the audio system may take its time to answer, and somebody waits for this report
    AVAudioSession *session = AVAudioSession.sharedInstance; // only asked, never activated
    NSMutableArray<NSString *> *ways = [NSMutableArray array];
    for (AVAudioSessionPortDescription *port in session.currentRoute.outputs) [ways addObject:port.portType];
    return [NSString stringWithFormat:@"out %@, volume %.2f, other sound %d, alone %d", ways.count ? [ways componentsJoinedByString:@"+"] : @"nowhere",
            (double)session.outputVolume, session.otherAudioPlaying, session.secondaryAudioShouldBeSilencedHint];
}

- (void)report {
    if (!_group) _group = RSAppGroupIsThere() ? @"yes" : @"no";
    [_lock lock];
    RSCore *core = _core;
    RSCoreCounts n = core ? RSCoreCount(core) : (RSCoreCounts){0};
    [_lock unlock];
    unsigned app = atomic_load(&_app);
    NSMutableString *note = [NSMutableString string];
    if (_reason) [note appendFormat:@"first rejected: %@; ", _reason];
    if (app) [note appendFormat:@"last app sound %.1f s ago; ", uptime() - atomic_load(&_lastApp)];
    [note appendFormat:@"%@; group %@; by hand %u (%d), made ready %u, unknown %u, early %llu, waiting %d, connections %llu, server takes it %d", self.surroundings, _group,
        atomic_load(&_byHand), atomic_load(&_openStatus), atomic_load(&_madeReady), atomic_load(&_unknown), n.early, n.waiting, n.connections, n.open];
    NSDictionary *info = @{
        @"t" : @"sourceInfo", @"video" : @(atomic_load(&_video)), @"app" : @(app), @"mic" : @(atomic_load(&_microphone)), @"sent" : @(n.sent), @"dropped" : @(n.dropped),
        @"rejected" : @(atomic_load(&_rejected)), @"peak" : @(round(n.peak / 32768.0 * 1e4) / 1e4), @"format" : _format ?: @"", @"note" : note, @"mem" : @(megabytes()),
    };
    NSData *json = [NSJSONSerialization dataWithJSONObject:info options:NSJSONWritingSortedKeys error:nil];
    if (!json) return;
    [_lock lock];
    if (_core) RSCoreSay(_core, json.bytes, json.length);
    [_lock unlock];
    // At first all of them, then every half minute.
    if (++_lines <= 60 || _lines % 10 == 0) [self write:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]];
}

/// The first buffer, and the first one that could not be used, are told at once.
- (void)first:(NSString *)format reason:(NSString *)reason {
    __weak RSSource *weakSelf = self;
    dispatch_async(_reports, ^{
        RSSource *me = weakSelf;
        if (!me) return;
        if (format && (!me->_format || (me->_formatIsBad && !reason))) { me->_format = format; me->_formatIsBad = reason != nil; }
        if (reason && !me->_reason) me->_reason = reason;
        [me report];
    });
}

- (void)reject:(NSString *)reason status:(OSStatus)status format:(NSString *)format {
    if (atomic_fetch_add(&_rejected, 1u)) return;
    NSString *text = status ? [NSString stringWithFormat:@"%@ (%d)", reason, (int)status] : reason;
    RSLogError("Source: rejected, %{public}@, %{public}@", text, format ?: @"-");
    [self first:format reason:text];
}

/// The bytes themselves, when Apple's own way to open the buffer fails.
- (OSStatus)copyBytesOf:(CMSampleBufferRef)sound into:(RSSoundBuffer *)one {
    CMBlockBufferRef data = CMSampleBufferGetDataBuffer(sound);
    size_t length = data ? CMBlockBufferGetDataLength(data) : 0;
    if (!length || length > 4 * 1024 * 1024) return kCMBlockBufferEmptyBBufErr;
    if (!_copy) _copy = [NSMutableData data];
    if (_copy.length < length) _copy.length = length;
    OSStatus status = CMBlockBufferCopyDataBytes(data, 0, length, _copy.mutableBytes);
    *one = (RSSoundBuffer){_copy.bytes, status ? 0 : length, 0};
    return status;
}

- (void)append:(CMSampleBufferRef)sound {
    BOOL first = atomic_fetch_add(&_app, 1u) == 0;
    atomic_store(&_lastApp, uptime());
    if (!sound) { [self reject:@"no buffer" status:0 format:nil]; return; }
    BOOL ready = CMSampleBufferDataIsReady(sound);
    if (!ready) {
        OSStatus status = CMSampleBufferMakeDataReady(sound);
        if (status) { [self reject:@"not ready" status:status format:nil]; return; }
        atomic_fetch_add(&_madeReady, 1u);
    }
    CMFormatDescriptionRef description = CMSampleBufferGetFormatDescription(sound);
    const AudioStreamBasicDescription *d = description && CMFormatDescriptionGetMediaType(description) == kCMMediaType_Audio
        ? CMAudioFormatDescriptionGetStreamBasicDescription(description) : NULL;
    if (!d) { [self reject:description ? @"not described as sound" : @"no format description" status:0 format:nil]; return; }
    CMItemCount samples = CMSampleBufferGetNumSamples(sound);
    CMTime at = CMSampleBufferGetPresentationTimeStamp(sound);

    struct { AudioBufferList list; AudioBuffer more[kMaxBuffers - 1]; } buffers;
    buffers.list.mNumberBuffers = 0;
    CMBlockBufferRef block = NULL;
    RSSoundBuffer parts[kMaxBuffers];
    int count = 0;
    OSStatus status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sound, NULL, &buffers.list, sizeof buffers, NULL, NULL, 0, &block);
    if (status == noErr) for (; count < (int)MIN(buffers.list.mNumberBuffers, (UInt32)kMaxBuffers); count++) {
        const AudioBuffer *b = &buffers.list.mBuffers[count];
        parts[count] = (RSSoundBuffer){b->mData, b->mDataByteSize, b->mNumberChannels};
    }

    [_lock lock]; // also of _copy and _last
    BOOL byHand = count == 0 || !parts[0].data || !parts[0].bytes;
    OSStatus copied = 0;
    if (byHand) {
        if (status && !atomic_load(&_openStatus)) atomic_store(&_openStatus, status);
        copied = [self copyBytesOf:sound into:&parts[0]];
        count = copied ? 0 : 1;
        if (count) atomic_fetch_add(&_byHand, 1u);
    }
    BOOL changed = memcmp(&_last, d, sizeof _last) != 0;
    if (changed) _last = *d;
    RSSoundDescription told = {
        .rate = d->mSampleRate, .channels = d->mChannelsPerFrame, .bits = d->mBitsPerChannel, .bytesPerFrame = d->mBytesPerFrame,
        .isFloat = (d->mFormatFlags & kAudioFormatFlagIsFloat) != 0, .bigEndian = (d->mFormatFlags & kAudioFormatFlagIsBigEndian) != 0,
        .split = (d->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0,
    };
    RSSoundFormat f = {0};
    const void *planes[2] = {NULL, NULL};
    size_t frames = 0;
    const char *wrong = d->mFormatID != kAudioFormatLinearPCM ? "compressed sound" : count ? RSLayOut(&told, parts, count, samples > 0 ? (size_t)samples : 0, &f, planes, &frames) : "the bytes cannot be had";
    if (!wrong && _core && !RSCorePush(_core, &f, planes, frames, CMTIME_IS_NUMERIC(at) ? CMTimeGetSeconds(at) : NAN)) wrong = "the core did not take it";
    [_lock unlock];

    if (first || changed || (wrong && !atomic_load(&_rejected))) {
        char kind[5] = {(char)(d->mFormatID >> 24), (char)(d->mFormatID >> 16), (char)(d->mFormatID >> 8), (char)d->mFormatID, 0};
        for (int i = 0; i < 4; i++) if (kind[i] < 32 || kind[i] > 126) kind[i] = '?';
        NSString *format = [NSString stringWithFormat:@"%s, %.0f Hz, %u channels, %u bits, flags 0x%x, %u bytes per frame, %u buffers of %lu bytes, %ld samples, stamp %@, ready %d", kind, d->mSampleRate,
            (unsigned)d->mChannelsPerFrame, (unsigned)d->mBitsPerChannel, (unsigned)d->mFormatFlags, (unsigned)d->mBytesPerFrame, (unsigned)buffers.list.mNumberBuffers,
            (unsigned long)(count ? parts[0].bytes : 0), (long)samples, CMTIME_IS_NUMERIC(at) ? [NSString stringWithFormat:@"%.3f", CMTimeGetSeconds(at)] : @"not a number", ready];
        RSLog("Source: sound arrives as %{public}@", format);
        if (changed && !first) [self log:[@"now " stringByAppendingString:format]];
        if (wrong) [self reject:@(wrong) status:copied ?: status format:format]; else if (first) [self first:format reason:nil];
    } else if (wrong) atomic_fetch_add(&_rejected, 1u);
    if (block) CFRelease(block);
}
@end
