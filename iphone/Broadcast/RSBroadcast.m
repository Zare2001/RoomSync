#import "RSBroadcast.h"
#import "RSCaptureSignals.h"
#import "RSLog.h"
#import "RSSource.h"

@implementation RSBroadcast {
    RSSource *_source;
    int _ask, _stop;
    BOOL _over, _closed; // _over: main queue
}

- (instancetype)init {
    if ((self = [super init])) _ask = _stop = NOTIFY_TOKEN_INVALID;
    return self;
}

- (void)broadcastStartedWithSetupInfo:(NSDictionary<NSString *, NSObject *> *)setupInfo {
    (void)setupInfo;
    RSLog("Broadcast: started");
    // First of all: the app has to know at once, so that it stays alive behind the music app. The sound goes through it.
    RSSignalSend(RSSignalOn);
    __weak RSBroadcast *weakSelf = self;
    _ask = RSSignalListen(RSSignalAsk, ^{
        RSBroadcast *me = weakSelf;
        if (me && !me->_over) RSSignalSend(RSSignalOn);
    });
    _stop = RSSignalListen(RSSignalStop, ^{ [weakSelf endWith:@"You stopped it in RoomSync."]; });
    RSSource *source = [RSSource new];
    source.logName = @"broadcast.log";
    source.onState = ^(RSSourceState state, NSString *message) {
        if (state == RSSourceEnded) [weakSelf endWith:message];
    };
    _source = source;
    [source start];
}

// Nothing arrives while it is paused. The time stamps go on, so the pause becomes silence, as it should.
- (void)broadcastPaused { [_source log:@"paused by iOS"]; }
- (void)broadcastResumed { [_source log:@"resumed by iOS"]; }

- (void)broadcastFinished {
    RSLog("Broadcast: finished");
    [_source log:@"finished by iOS"];
    [self close];
}

- (void)processSampleBuffer:(CMSampleBufferRef)sampleBuffer withType:(RPSampleBufferType)sampleBufferType {
    // The picture and the microphone are let go unread. That also keeps this process far below the 50 MB that iOS allows it.
    switch (sampleBufferType) {
        case RPSampleBufferTypeAudioApp: [_source append:sampleBuffer]; break;
        case RPSampleBufferTypeVideo: [_source count:RSUnusedVideo]; break;
        case RPSampleBufferTypeAudioMic: [_source count:RSUnusedMicrophone]; break;
        default: [_source count:RSUnusedUnknown];
    }
}

/// iOS shows the message: "Live Broadcast to RoomSync has stopped due to: ..."
- (void)endWith:(NSString *)message {
    if (_over) return;
    _over = YES;
    [self close];
    NSString *text = message ?: @"RoomSync ended it.";
    [self finishBroadcastWithError:[NSError errorWithDomain:@"RoomSync" code:1 userInfo:@{NSLocalizedDescriptionKey : text, NSLocalizedFailureReasonErrorKey : text}]];
}

/// iOS may call broadcastFinished on a queue of its own, also after endWith:.
- (void)close {
    @synchronized(self) {
        if (_closed) return;
        _closed = YES;
    }
    [_source stop];
    if (_ask != NOTIFY_TOKEN_INVALID) notify_cancel(_ask);
    if (_stop != NOTIFY_TOKEN_INVALID) notify_cancel(_stop);
    _ask = _stop = NOTIFY_TOKEN_INVALID;
    RSSignalSend(RSSignalOff);
}
@end
