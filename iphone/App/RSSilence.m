#import "RSSilence.h"
#import "RSLog.h"
#import <AVFoundation/AVFoundation.h>
#import <UIKit/UIKit.h>

// How this gets along with everything else that makes sound:
// - WebKit plays and records in a process of its own with a session of its own. The session here is a second one, of the
//   kind "playback, mix with others": it interrupts nobody, neither WebKit nor the Music app, and asks for no microphone,
//   sample rate or loudspeaker.
// - Which way the sound goes (loudspeaker, earpiece, headphones) follows from all sessions together, and the last one to be
//   activated counts most. So the session is activated once and then left alone, and while the page records, nothing is
//   started or activated here at all: a change of route in the middle of a measurement would spoil it.
// - A phone call, Siri or an alarm stops the silence. It starts again when they end, or at the next check, whichever comes first.
// - Spotify and the like do not stop it: who mixes with others is not interrupted by them.
// Only a phone can show: how long iOS keeps an app alive that plays nothing but silence, whether it may start again while
// locked after a call (it may refuse until the app is on the screen), and whether recording in the page stops it. When it
// does not work, the room pauses while the phone is locked, and RSHost's "wake" repairs it afterwards.

NSNotificationName const RSSilenceDidChange = @"RSSilenceDidChange";
static const uint64_t kCheckSeconds = 5;

@implementation RSSilence {
    AVAudioPlayer *_player;
    RSSilenceReason _reasons;
    BOOL _activated, _complained;
    dispatch_source_t _timer;
    NSTimeInterval _place, _placeAt; // where the player was at the last check, and when that was
    UIBackgroundTaskIdentifier _task;
}

+ (RSSilence *)shared {
    static RSSilence *shared;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ shared = [RSSilence new]; });
    return shared;
}

- (instancetype)init {
    if ((self = [super init])) {
        _task = UIBackgroundTaskInvalid;
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [center addObserver:self selector:@selector(interruption:) name:AVAudioSessionInterruptionNotification object:nil];
        [center addObserver:self selector:@selector(somethingChanged:) name:AVAudioSessionRouteChangeNotification object:nil];
        [center addObserver:self selector:@selector(mediaReset:) name:AVAudioSessionMediaServicesWereResetNotification object:nil];
        [center addObserver:self selector:@selector(leavesScreen:) name:UIApplicationDidEnterBackgroundNotification object:nil];
        [center addObserver:self selector:@selector(somethingChanged:) name:UIApplicationDidBecomeActiveNotification object:nil];
    }
    return self;
}

/// Eight seconds of nothing, 16 bits, mono.
static NSData *nothing(void) {
    const uint32_t rate = 8000, bytes = rate * 2 * 8;
    struct __attribute__((packed)) {
        char riff[4]; uint32_t size; char wave[8]; uint32_t formatSize; uint16_t pcm, channels; uint32_t rate, perSecond;
        uint16_t perFrame, bits; char data[4]; uint32_t dataSize;
    } head = {{'R', 'I', 'F', 'F'}, 36 + bytes, {'W', 'A', 'V', 'E', 'f', 'm', 't', ' '}, 16, 1, 1, rate, rate * 2, 2, 16, {'d', 'a', 't', 'a'}, bytes};
    NSMutableData *data = [NSMutableData dataWithBytes:&head length:sizeof head];
    [data increaseLengthBy:bytes];
    return data;
}

- (BOOL)onScreen { return UIApplication.sharedApplication.applicationState != UIApplicationStateBackground; }

- (void)want:(BOOL)want because:(RSSilenceReason)reason {
    RSSilenceReason before = _reasons;
    if (want) _reasons |= reason; else _reasons &= ~reason;
    if (_reasons == before) return;
    RSLog("Silence: reasons %lu", (unsigned long)_reasons);
    if (!_reasons) { [self stop]; return; }
    if (!before) {
        _timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
        dispatch_source_set_timer(_timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kCheckSeconds * NSEC_PER_SEC)), kCheckSeconds * NSEC_PER_SEC, NSEC_PER_SEC);
        __weak RSSilence *weakSelf = self;
        dispatch_source_set_event_handler(_timer, ^{ [weakSelf check]; });
        dispatch_resume(_timer);
    }
    [self play];
}

- (void)play {
    if (!_reasons) return;
    if (!_player.playing) {
        if (_yields && self.onScreen) { [self tell]; return; }
        NSError *error = nil;
        AVAudioSession *session = AVAudioSession.sharedInstance;
        if (!_activated) {
            _activated = [session setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeDefault options:AVAudioSessionCategoryOptionMixWithOthers error:&error]
                && [session setActive:YES error:&error];
        }
        if (_activated && !_player) {
            _player = [[AVAudioPlayer alloc] initWithData:nothing() fileTypeHint:AVFileTypeWAVE error:&error];
            _player.numberOfLoops = -1;
        }
        BOOL good = _activated && [_player play];
        _placeAt = 0;
        if (!good) _activated = NO; // activate again next time
        if (good || !_complained) RSLog("Silence: %d, error %ld", good, (long)error.code);
        _complained = !good;
    }
    [self tell];
}

- (void)tell {
    if (_player.playing) [self endTask];
    BOOL alive = _player.playing || _task != UIBackgroundTaskInvalid;
    if (alive == _alive) return;
    _alive = alive;
    [NSNotificationCenter.defaultCenter postNotificationName:RSSilenceDidChange object:self];
}

/// Every few seconds: is it really playing? Long silence is no guarantee.
- (void)check {
    if (!_reasons) return;
    NSTimeInterval place = _player.currentTime, now = NSProcessInfo.processInfo.systemUptime;
    if (_placeAt == 0 || now - _placeAt > 2) {
        // It says that it plays, but does not get on.
        if (_player.playing && _placeAt > 0 && place == _place) {
            RSLogError("The silence stands still");
            [_player stop];
            _player = nil;
            _activated = NO;
        }
        _place = place;
        _placeAt = now;
    }
    [self play];
}

- (void)setYields:(BOOL)yields {
    if (_yields == yields) return;
    _yields = yields;
    if (yields && _player.playing && self.onScreen) { [_player pause]; [self tell]; } // the session stays as it is
    else [self play];
}

- (void)stop {
    if (_timer) dispatch_source_cancel(_timer);
    _timer = nil;
    [_player stop];
    _player = nil;
    _placeAt = 0;
    [self endTask];
    if (_activated) {
        _activated = NO;
        AVAudioSession *session = AVAudioSession.sharedInstance;
        [session setActive:NO error:nil];
        [session setCategory:AVAudioSessionCategoryPlayback error:nil]; // as AppDelegate had set it
    }
    [self tell];
}

#pragma mark What iOS says

// These may come on any queue.

- (void)interruption:(NSNotification *)note {
    AVAudioSessionInterruptionType type = [note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self->_reasons) return;
        self->_activated = NO;
        if (type != AVAudioSessionInterruptionTypeBegan) { [self play]; return; }
        if (!self.onScreen) [self beginTask];
        [self tell];
    });
}

- (void)somethingChanged:(NSNotification *)note {
    (void)note;
    dispatch_async(dispatch_get_main_queue(), ^{ [self play]; });
}

/// During a call, for instance, nothing can be started; then at least the short time that iOS grants.
- (void)leavesScreen:(NSNotification *)note {
    (void)note;
    [self play];
    if (!_reasons || _player.playing) return;
    [self beginTask];
    [self tell];
}

- (void)mediaReset:(NSNotification *)note {
    (void)note;
    dispatch_async(dispatch_get_main_queue(), ^{
        self->_player = nil;
        self->_activated = NO;
        [self play];
    });
}

/// Half a minute or so in which the app goes on without sound: enough for Siri, an alarm or a call that is declined.
- (void)beginTask {
    if (_task != UIBackgroundTaskInvalid) return;
    __weak RSSilence *weakSelf = self;
    _task = [UIApplication.sharedApplication beginBackgroundTaskWithName:@"Keep the room open" expirationHandler:^{
        RSSilence *me = weakSelf;
        [me endTask];
        [me tell];
    }];
}

- (void)endTask {
    if (_task == UIBackgroundTaskInvalid) return;
    UIBackgroundTaskIdentifier task = _task;
    _task = UIBackgroundTaskInvalid;
    [UIApplication.sharedApplication endBackgroundTask:task];
}
@end
