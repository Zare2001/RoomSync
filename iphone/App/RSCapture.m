#import "RSCapture.h"
#import "RSCaptureSignals.h"
#import "RSLog.h"
#import "RSSource.h"
#import <ReplayKit/ReplayKit.h>
#if __has_include(<ScreenCaptureKit/ScreenCaptureKit.h>)
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#define RS_SCREENCAPTUREKIT 1
#else
#define RS_SCREENCAPTUREKIT 0
#endif

// How the app knows that the broadcast runs (iOS 16.4 - 26). The extension is a process of its own, and without an App
// Group there is no shared memory. What there is:
// - UIScreen.captured is also YES for an ordinary screen recording and for AirPlay, and says nothing about whose it is.
//   So it only gives the occasion to ask.
// - Darwin notifications name exactly our extension and arrive at once, also while the app is behind another app. But an
//   extension that iOS kills cannot say goodbye.
// So: the extension says "on" and "off", and in doubt the app asks. An extension that does not answer is not there.

static const NSTimeInterval kAnswer = 1.5; // seconds the extension has to answer

#if RS_SCREENCAPTUREKIT
API_AVAILABLE(ios(27.0))
@interface RSCapture () <SCContentSharingPickerObserver, SCStreamDelegate, SCStreamOutput>
@end
#endif

@implementation RSCapture {
    int _heardOn, _heardOff;
    int _question; // only the newest one counts
    RPSystemBroadcastPickerView *_picker;
    // iOS 27
    id _stream; // SCStream
    RSSource *_source;
    dispatch_queue_t _queue;
    BOOL _observing;
}

/// Of the extension inside this very app: the installer decides about the first part of the name.
+ (NSString *)extensionIdentifier {
    static NSString *found;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSURL *folder = NSBundle.mainBundle.builtInPlugInsURL;
        NSArray<NSURL *> *items = folder ? [NSFileManager.defaultManager contentsOfDirectoryAtURL:folder includingPropertiesForKeys:nil options:0 error:nil] : nil;
        for (NSURL *item in items) {
            NSString *name = [NSBundle bundleWithURL:item].bundleIdentifier;
            if ([name hasSuffix:RSBroadcastSuffix]) found = name;
        }
    });
    return found;
}

+ (BOOL)isAvailable {
#if RS_SCREENCAPTUREKIT
    if (@available(iOS 27.0, *)) return SCContentSharingPicker.sharedPicker.available;
#endif
    if (@available(iOS 27.0, *)) return NO; // the extension is no longer supported there
    return self.extensionIdentifier != nil;
}

- (instancetype)init {
    if ((self = [super init])) {
        _heardOn = _heardOff = NOTIFY_TOKEN_INVALID;
        _queue = dispatch_queue_create("roomsync.capture", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
        if (@available(iOS 27.0, *)) return self;
        RSLog("Capture: extension %{public}@, app group %d", RSCapture.extensionIdentifier ?: @"none", RSAppGroupIsThere());
        __weak RSCapture *weakSelf = self;
        _heardOn = RSSignalListen(RSSignalOn, ^{ [weakSelf broadcast:YES]; });
        _heardOff = RSSignalListen(RSSignalOff, ^{ [weakSelf broadcast:NO]; });
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [center addObserver:self selector:@selector(check) name:UIScreenCapturedDidChangeNotification object:nil];
        [center addObserver:self selector:@selector(check) name:UIApplicationDidBecomeActiveNotification object:nil];
        dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf check]; });
    }
    return self;
}

- (void)dealloc {
    if (_heardOn != NOTIFY_TOKEN_INVALID) notify_cancel(_heardOn);
    if (_heardOff != NOTIFY_TOKEN_INVALID) notify_cancel(_heardOff);
}

- (void)set:(BOOL)on message:(NSString *)message {
    if (_on == on && !message) return;
    if (_on != on) RSLog("Capture: %{public}@", on ? @"on" : @"off");
    _on = on;
    if (_onChange) _onChange(on, message);
}

- (void)startFrom:(UIView *)view {
#if RS_SCREENCAPTUREKIT
    if (@available(iOS 27.0, *)) { [self pick]; return; }
#endif
    [self showBroadcastPickerIn:view];
}

- (void)stop {
#if RS_SCREENCAPTUREKIT
    if (@available(iOS 27.0, *)) { [self endStream:nil]; return; }
#endif
    RSSignalSend(RSSignalStop);
    [self check];
}

- (void)check {
    if (@available(iOS 27.0, *)) return;
    int question = ++_question;
    RSSignalSend(RSSignalAsk);
    if (!_on) return; // an answer switches it on
    __weak RSCapture *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kAnswer * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        RSCapture *me = weakSelf;
        if (me && me->_question == question) [me set:NO message:nil];
    });
}

#pragma mark iOS 16.4 - 26

- (void)broadcast:(BOOL)on {
    ++_question; // that is the answer
    [self set:on message:nil];
}

static UIButton *buttonIn(UIView *view) {
    if ([view isKindOfClass:UIButton.class]) return (UIButton *)view;
    for (UIView *inner in view.subviews) {
        UIButton *button = buttonIn(inner);
        if (button) return button;
    }
    return nil;
}

/// Apple has no call for "show the picker", only a view with a button. The button is pressed from here.
- (void)showBroadcastPickerIn:(UIView *)view {
    NSString *extension = RSCapture.extensionIdentifier;
    [_picker removeFromSuperview];
    _picker = nil;
    if (!extension) { [self set:_on message:@"This copy of RoomSync cannot do that. Install the app again from the Mac."]; return; }
    _picker = [[RPSystemBroadcastPickerView alloc] initWithFrame:CGRectMake(0, 0, 44, 44)];
    _picker.preferredExtension = extension;
    _picker.showsMicrophoneButton = NO;
    _picker.alpha = 0.02; // there, but not to be seen or touched
    _picker.userInteractionEnabled = NO;
    _picker.accessibilityElementsHidden = YES;
    [view insertSubview:_picker atIndex:0];
    UIButton *button = buttonIn(_picker);
    RSLog("Capture: shows the picker, button %d", button != nil);
    if (button) [button sendActionsForControlEvents:UIControlEventTouchUpInside];
    else [self set:_on message:@"Open Control Center, hold the Screen Recording button, choose RoomSync, and press Start Broadcast."];
}

#pragma mark iOS 27

#if RS_SCREENCAPTUREKIT
- (void)pick API_AVAILABLE(ios(27.0)) {
    if (_stream) { [self set:YES message:nil]; return; }
    SCContentSharingPicker *picker = SCContentSharingPicker.sharedPicker;
    SCContentSharingPickerConfiguration *controls = [SCContentSharingPickerConfiguration new];
    controls.showsMicrophoneControl = NO;
    controls.showsCameraControl = NO;
    picker.defaultConfiguration = controls;
    if (!_observing) [picker addObserver:self];
    _observing = YES;
    picker.active = YES;
    [picker present]; // the whole screen: only then the sound of the other apps is part of it
}

- (void)contentSharingPicker:(SCContentSharingPicker *)picker didCancelForStream:(SCStream *)stream API_AVAILABLE(ios(27.0)) {
    (void)picker;
    (void)stream;
    RSLog("Capture: picker closed");
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self->_stream) return;
        SCContentSharingPicker.sharedPicker.active = NO;
        if (self->_onChange) self->_onChange(NO, nil);
    });
}

- (void)contentSharingPickerStartDidFailWithError:(NSError *)error API_AVAILABLE(ios(27.0)) {
    RSLogError("Capture: picker failed, %{public}@", error);
    dispatch_async(dispatch_get_main_queue(), ^{ [self set:self->_on message:@"iOS did not show the choice. Try again."]; });
}

- (void)contentSharingPicker:(SCContentSharingPicker *)picker didUpdateWithFilter:(SCContentFilter *)filter forStream:(SCStream *)stream API_AVAILABLE(ios(27.0)) {
    (void)picker;
    (void)stream;
    dispatch_async(dispatch_get_main_queue(), ^{ [self captureWith:filter]; });
}

- (void)captureWith:(SCContentFilter *)filter API_AVAILABLE(ios(27.0)) {
    if (_stream) return;
    SCStreamConfiguration *c = [SCStreamConfiguration new];
    c.capturesAudio = YES;
    c.sampleRate = 48000;
    c.channelCount = 2;
    c.excludesCurrentProcessAudio = YES; // iOS 27.0 ignores it, which does no harm: this app is silent
    c.width = 90; // nobody looks at the picture
    c.height = 196;
    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:c delegate:self];
    NSError *error = nil;
    // The picture is asked for as well and thrown away: Apple's own example always does so.
    if (![stream addStreamOutput:self type:SCStreamOutputTypeAudio sampleHandlerQueue:_queue error:&error]
        || ![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:_queue error:&error]) {
        [self set:NO message:[self wordsFor:error]];
        return;
    }
    _stream = stream;
    __weak RSCapture *weakSelf = self;
    RSSource *source = [RSSource new];
    source.onState = ^(RSSourceState state, NSString *message) {
        if (state == RSSourceEnded) [weakSelf endStream:message];
    };
    dispatch_sync(_queue, ^{ self->_source = source; });
    [stream startCaptureWithCompletionHandler:^(NSError *problem) {
        dispatch_async(dispatch_get_main_queue(), ^{
            RSCapture *me = weakSelf;
            if (!me || me->_stream != stream) return;
            if (problem) { [me ended:stream with:problem]; return; }
            [source start];
            [me set:YES message:nil];
        });
    }];
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type API_AVAILABLE(ios(27.0)) {
    (void)stream;
    if (type == SCStreamOutputTypeAudio) [_source append:sampleBuffer]; // on _queue
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error API_AVAILABLE(ios(27.0)) {
    dispatch_async(dispatch_get_main_queue(), ^{ [self ended:stream with:error]; });
}

- (NSString *)wordsFor:(NSError *)error API_AVAILABLE(ios(27.0)) {
    RSLogError("Capture: %{public}@", error);
    if ([error.domain isEqualToString:SCStreamErrorDomain]) {
        if (error.code == SCStreamErrorUserStopped || error.code == SCStreamErrorUserDeclined) return nil; // the person did it
        if (error.code == SCStreamErrorSystemStoppedStream) return @"iOS ended it. Start it again.";
    }
    return [NSString stringWithFormat:@"iOS ended it: %@", error.localizedDescription ?: @"unknown reason"];
}

/// It is over already: nothing to stop but what hangs on it.
- (void)ended:(SCStream *)stream with:(NSError *)error API_AVAILABLE(ios(27.0)) {
    if (_stream != stream) return;
    _stream = nil;
    [self letGo:[self wordsFor:error]];
}

- (void)endStream:(NSString *)message API_AVAILABLE(ios(27.0)) {
    SCStream *stream = _stream;
    if (!stream) return;
    _stream = nil;
    [stream stopCaptureWithCompletionHandler:^(NSError *error) { if (error) RSLogError("Capture: stopping, %{public}@", error); }];
    [self letGo:message];
}

- (void)letGo:(NSString *)message API_AVAILABLE(ios(27.0)) {
    __block RSSource *source;
    dispatch_sync(_queue, ^{
        source = self->_source;
        self->_source = nil;
    });
    [source stop];
    SCContentSharingPicker.sharedPicker.active = NO;
    [self set:NO message:message];
}
#endif
@end
