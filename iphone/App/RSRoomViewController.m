#import "RSRoomViewController.h"
#import "RSPickerViewController.h"
#import "RSCapture.h"
#import "RSHost.h"
#import "RSSilence.h"
#import "RSTheme.h"
#import "RSLog.h"
#import <AVFoundation/AVFoundation.h>
#import <CallKit/CallKit.h>
#import <WebKit/WebKit.h>

static void later(NSTimeInterval seconds, dispatch_block_t block) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)), dispatch_get_main_queue(), block);
}

/// WebKit wants every answer exactly once, and stops the app otherwise. This gives the default answer at the latest when
/// the question itself disappears without one.
@interface RSAnswer : NSObject
- (instancetype)initWithBlock:(void (^)(id _Nullable))block;
- (void)give:(nullable id)value;
@end
@implementation RSAnswer { void (^_block)(id); }
- (instancetype)initWithBlock:(void (^)(id))block { if ((self = [super init])) _block = [block copy]; return self; }
- (void)give:(id)value { void (^block)(id) = _block; _block = nil; if (block) block(value); }
- (void)dealloc { [self give:nil]; }
@end

/// The web view's configuration keeps its message handler alive for ever; so it gets this one instead of the controller.
@interface RSMessages : NSObject <WKScriptMessageHandler>
@property (nonatomic, weak) id<WKScriptMessageHandler> target;
@end
@implementation RSMessages
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    [self.target userContentController:controller didReceiveScriptMessage:message];
}
@end

static void *kThemeColor = &kThemeColor;
static void *kMicrophone = &kMicrophone;
static NSString *const kToldHidden = @"toldHidden";
static const NSTimeInterval kPickSeconds = 60;

/// One for as long as the app runs: a broadcast does not end with the page or with this screen's controller by itself.
static RSCapture *capture(void) {
    static RSCapture *one;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ one = [RSCapture new]; });
    return one;
}
static const NSTimeInterval kDimAfter = 60;

@interface RSRoomViewController () <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, RSTunnelDelegate, CXCallObserverDelegate>
@end

@implementation RSRoomViewController {
    RSRoom *_room;
    RSTunnel *_tunnel;
    void (^_leave)(void);
    WKWebView *_web;
    RSMessageView *_overlay;
    CXCallObserver *_calls;

    uint16_t _port;         // the page was loaded from here
    BOOL _pageReady;        // loaded, and it is RoomSync
    BOOL _failed;           // the overlay shows a problem
    BOOL _background, _active, _closed, _asking;
    int _attempt;           // of loading the page; older ones are ignored
    int _quickRetries;
    int _crashes;
    NSDate *_firstCrash;
    NSString *_announced;   // certificate, from the network
    int _backgroundRun;

    BOOL _joined, _playing, _inCall, _wasInactive;
    NSString *_role;

    // Only when this device is the host:
    uint16_t _hostPort;
    BOOL _hostDown;         // the overlay says that the room has stopped
    BOOL _hostRestarts;     // or that it is being opened again

    int _captureRun;        // attempts to hand over the sound of this iPhone's other apps
    NSString *_captureText; // why that ended, until the app is on the screen to say so
    BOOL _asleep;           // the tunnel, because iOS stops the app

    BOOL _keyboard, _dimmed;
    NSTimer *_dimTimer;
    NSTimeInterval _lastTouch;
    UIView *_dark;
    CGFloat _brightness, _dimBrightness;
}

- (instancetype)initWithRoom:(RSRoom *)room tunnel:(RSTunnel *)tunnel leave:(void (^)(void))leave {
    if ((self = [super initWithNibName:nil bundle:nil])) {
        _room = room;
        _tunnel = tunnel;
        _tunnel.delegate = self;
        _announced = room.fingerprint;
        _hostPort = room.port;
        _leave = [leave copy];
        _active = YES;
    }
    return self;
}

- (void)dealloc {
    [_web removeObserver:self forKeyPath:@"themeColor" context:kThemeColor];
    [_web removeObserver:self forKeyPath:@"microphoneCaptureState" context:kMicrophone];
    [_dimTimer invalidate];
    [_tunnel close];
}

#pragma mark View

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.rsBackground;

    _web = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:[self configuration]];
    _web.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    _web.navigationDelegate = self;
    _web.UIDelegate = self;
    _web.allowsLinkPreview = NO;
    _web.allowsBackForwardNavigationGestures = NO;
    _web.opaque = NO; // no white flash before the page has its colours
    _web.backgroundColor = UIColor.clearColor;
    _web.scrollView.backgroundColor = UIColor.clearColor;
    _web.scrollView.bounces = NO;
    _web.scrollView.bouncesZoom = NO;
    _web.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever; // the page keeps clear of the notch itself
    _web.inspectable = YES; // Safari on the owner's Mac can look inside
    [_web addObserver:self forKeyPath:@"themeColor" options:NSKeyValueObservingOptionNew context:kThemeColor];
    [_web addObserver:self forKeyPath:@"microphoneCaptureState" options:NSKeyValueObservingOptionNew context:kMicrophone];
    [self.view addSubview:_web];

    _overlay = [[RSMessageView alloc] initWithFrame:self.view.bounds];
    _overlay.autoresizingMask = _web.autoresizingMask;
    [self.view addSubview:_overlay];

    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:self selector:@selector(interruption:) name:AVAudioSessionInterruptionNotification object:nil];
    [center addObserver:self selector:@selector(routeChange:) name:AVAudioSessionRouteChangeNotification object:nil];
    [center addObserver:self selector:@selector(mediaReset:) name:AVAudioSessionMediaServicesWereResetNotification object:nil];
    [center addObserver:self selector:@selector(keyboardShows:) name:UIKeyboardWillShowNotification object:nil];
    [center addObserver:self selector:@selector(keyboardHides:) name:UIKeyboardWillHideNotification object:nil];
    _calls = [CXCallObserver new];
    [_calls setDelegate:self queue:nil];

    if (_room.own) {
        __weak RSRoomViewController *weakSelf = self;
        RSHost.shared.onChange = ^{ [weakSelf hostChanged]; };
    }
    [center addObserver:self selector:@selector(aliveChanged) name:RSSilenceDidChange object:nil];
    [self listenToCapture];
    [self start];
}

- (WKWebViewConfiguration *)configuration {
    WKWebViewConfiguration *c = [WKWebViewConfiguration new];
    c.allowsInlineMediaPlayback = YES;
    c.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    c.allowsPictureInPictureMediaPlayback = NO;
    c.allowsAirPlayForMediaPlayback = NO; // it would arrive seconds late
    c.upgradeKnownHostsToHTTPS = NO;
    c.applicationNameForUserAgent = @"Mobile/15E148 RoomSyncApp/1"; // the first part is what iOS puts there otherwise

    NSMutableDictionary *about = [@{@"version": @"1.0", @"room": _room.name} mutableCopy];
    if (_room.own) about[@"hosting"] = @YES;
    if (RSCapture.available) about[@"capture"] = @YES;
    NSData *json = [NSJSONSerialization dataWithJSONObject:about options:0 error:nil];
    NSString *info = json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : @"{\"version\":\"1.0\",\"room\":\"\"}";
    // Besides the contract: tells the app when the microphone was refused, so that it can offer the way to Settings.
    NSString *start = [NSString stringWithFormat:
        @"window.roomsyncApp=%@;"
         "(function(){var m=navigator.mediaDevices;if(!m||!m.getUserMedia)return;var g=m.getUserMedia.bind(m);"
         "m.getUserMedia=function(c){return g(c).catch(function(e){"
         "if(e&&e.name==='NotAllowedError')try{webkit.messageHandlers.roomsync.postMessage({t:'micDenied'})}catch(x){}throw e})}})();", info];
    // No zoom, not even when a small text field gets the focus.
    NSString *end = @"(function(){var v=document.querySelector('meta[name=viewport]');"
                     "if(v&&!/maximum-scale/.test(v.content))v.content+=', maximum-scale=1, user-scalable=no'})();";
    WKUserContentController *scripts = c.userContentController;
    [scripts addUserScript:[[WKUserScript alloc] initWithSource:start injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    [scripts addUserScript:[[WKUserScript alloc] initWithSource:end injectionTime:WKUserScriptInjectionTimeAtDocumentEnd forMainFrameOnly:YES]];
    RSMessages *messages = [RSMessages new];
    messages.target = self;
    [scripts addScriptMessageHandler:messages name:@"roomsync"];
    return c;
}

- (UIStatusBarStyle)preferredStatusBarStyle {
    UIColor *color = _overlay.hidden ? _web.themeColor : nil;
    CGFloat r, g, b, a;
    if (!color || ![color getRed:&r green:&g blue:&b alpha:&a]) return UIStatusBarStyleDefault;
    return 0.299 * r + 0.587 * g + 0.114 * b < 0.5 ? UIStatusBarStyleLightContent : UIStatusBarStyleDarkContent;
}

- (BOOL)prefersHomeIndicatorAutoHidden { return _dimmed; }

- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    if (context == kMicrophone) {
        if (!_closed) RSSilence.shared.yields = _web.microphoneCaptureState != WKMediaCaptureStateNone;
        return;
    }
    if (context != kThemeColor) { [super observeValueForKeyPath:path ofObject:object change:change context:context]; return; }
    self.view.backgroundColor = _web.themeColor ?: UIColor.rsBackground;
    [self setNeedsStatusBarAppearanceUpdate];
}

#pragma mark Loading the page

- (void)start {
    if (_closed) return;
    int attempt = ++_attempt;
    _pageReady = NO;
    _failed = NO;
    [self notJoined];
    __weak RSRoomViewController *weakSelf = self;
    [self cover];
    [_overlay showTitle:[NSString stringWithFormat:@"Opening “%@”", _room.name] text:nil busy:YES
                  first:_room.own ? @"Stop hosting" : @"Cancel" action:^{ [weakSelf askToLeave]; } second:nil action:nil];
    [_tunnel cancelProbe];
    [_tunnel open:^(uint16_t port) {
        RSRoomViewController *me = weakSelf;
        if (!me || me->_closed || attempt != me->_attempt) return;
        if (!port) { [me noPort]; return; }
        [me load:port];
    }];
    later(25, ^{
        RSRoomViewController *me = weakSelf;
        if (!me || attempt != me->_attempt || me->_pageReady || me->_failed || me->_background) return;
        RSLogError("The page takes too long");
        [me findOut];
    });
}

- (void)load:(uint16_t)port {
    _port = port;
    NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"http://localhost:%d/", port]];
    [_web loadRequest:[NSURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:20]];
}

- (void)cover {
    _overlay.hidden = NO;
    _overlay.alpha = 1;
    [self setNeedsStatusBarAppearanceUpdate];
}

- (void)uncover {
    if (_overlay.hidden) return;
    RSMessageView *overlay = _overlay;
    int attempt = _attempt;
    __weak RSRoomViewController *weakSelf = self;
    [UIView animateWithDuration:0.25 animations:^{ overlay.alpha = 0; } completion:^(BOOL done) {
        (void)done;
        RSRoomViewController *me = weakSelf;
        if (!me || attempt != me->_attempt || me->_failed) return; // needed again meanwhile
        overlay.hidden = YES;
        [me setNeedsStatusBarAppearanceUpdate];
        UIAccessibilityPostNotification(UIAccessibilityScreenChangedNotification, me->_web);
    }];
}

- (void)pageIsThere {
    if (_pageReady || _failed || _closed) return;
    _pageReady = YES;
    _quickRetries = 0;
    RSLog("Page loaded");
    [self uncover];
}

/// The page could not be loaded: ask the host directly what is wrong, for that says more than WebKit does.
- (void)findOut {
    if (_closed || _failed) return;
    int attempt = _attempt;
    __weak RSRoomViewController *weakSelf = self;
    [_tunnel probeForSeconds:6 done:^(RSProblem problem, NSString *seen) {
        RSRoomViewController *me = weakSelf;
        if (!me || me->_closed || attempt != me->_attempt || me->_pageReady) return;
        if (problem == RSProblemNone && me->_quickRetries++ < 2) { [me start]; return; }
        if (problem == RSProblemIdentity && seen) [me tunnel:me->_tunnel sawIdentity:seen];
        [me fail:problem];
    }];
}

- (void)fail:(RSProblem)problem {
    NSString *title, *text;
    if (problem == RSProblemNone) {
        title = @"The page does not open";
        text = _room.own ? @"Your room is open, but its page does not load on this device. Try again. If that does not help, close RoomSync and open it again."
            : [NSString stringWithFormat:@"“%@” answers, but its RoomSync page does not load. Restart RoomSync on it, then try again.", _room.name];
    } else if (_room.own) {
        title = @"Your room does not answer";
        text = @"It is being opened again. This can take a few seconds.";
        [RSHost.shared wake];
    } else RSDescribeProblem(problem, _room, &title, &text);
    [self failWithTitle:title text:text settings:problem == RSProblemLocalNetwork && !_room.own];
    // When the host answers but its page is wrong, trying for ever would only flicker.
    if (problem != RSProblemNone && problem != RSProblemNotSecure) [self lookAgain:_attempt];
}

- (void)noPort {
    [self failWithTitle:@"RoomSync could not start" text:@"Close the app completely and open it again. If that does not help, restart this device." settings:NO];
}

- (void)failWithTitle:(NSString *)title text:(NSString *)text settings:(BOOL)settings {
    ++_attempt;
    _failed = YES;
    _pageReady = NO;
    [_web stopLoading];
    [self notJoined];
    __weak RSRoomViewController *weakSelf = self;
    [self cover];
    [_overlay showTitle:title text:text busy:NO
                  first:settings ? @"Open Settings" : @"Try again" action:^{ if (settings) RSOpenSettings(); else [weakSelf tryAgain]; }
                 second:_room.own ? @"Stop hosting" : @"Other rooms" action:^{ [weakSelf askToLeave]; }];
}

- (void)tryAgain {
    _quickRetries = 0;
    if (_room.own && RSHost.shared.state != RSHostRunning) [self restartHost]; else [self start];
}

/// While a problem is on the screen: the page comes back by itself when the host does.
- (void)lookAgain:(int)attempt {
    __weak RSRoomViewController *weakSelf = self;
    later(5, ^{
        RSRoomViewController *me = weakSelf;
        if (!me || me->_closed || attempt != me->_attempt || !me->_failed || me->_background) return;
        [me->_tunnel probeForSeconds:3 done:^(RSProblem problem, NSString *seen) {
            (void)seen;
            RSRoomViewController *again = weakSelf;
            if (!again || again->_closed || attempt != again->_attempt || !again->_failed) return;
            if (problem == RSProblemNone && !again.presentedViewController) [again start]; else [again lookAgain:attempt];
        }];
    });
}

/// Asks first when that would end the room for everybody.
- (void)askToLeave {
    RSHost *host = RSHost.shared;
    if (!_room.own || host.state != RSHostRunning) { [self leave]; return; }
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Stop hosting?"
        message:host.clients > 0 ? @"The music stops for everybody." : @"Nobody else is in your room right now." preferredStyle:UIAlertControllerStyleAlert];
    __weak RSRoomViewController *weakSelf = self;
    [alert addAction:[UIAlertAction actionWithTitle:@"Keep hosting" style:UIAlertActionStyleCancel handler:nil]];
    [alert addAction:[UIAlertAction actionWithTitle:@"Stop hosting" style:UIAlertActionStyleDestructive handler:^(UIAlertAction *a) { (void)a; [weakSelf leave]; }]];
    [self ask:alert];
}

- (void)leave {
    if (_closed) return;
    void (^leave)(void) = _leave;
    [self close];
    if (_room.own) [RSHost.shared stop];
    leave();
}

- (void)close {
    if (_closed) return;
    _closed = YES;
    ++_attempt;
    ++_backgroundRun;
    if (_room.own) RSHost.shared.onChange = nil;
    [self endCapture];
    RSSilence.shared.yields = NO;
    [self notJoined];
    _web.navigationDelegate = nil;
    _web.UIDelegate = nil;
    [_web.configuration.userContentController removeScriptMessageHandlerForName:@"roomsync"];
    [_web stopLoading];
    [_web loadHTMLString:@"" baseURL:nil]; // silence at once, not only when the web view is gone
    [_calls setDelegate:nil queue:nil];
    [_tunnel close];
}

#pragma mark WKNavigationDelegate

- (BOOL)isPage:(NSURL *)url {
    return [url.scheme isEqualToString:@"http"] && [url.host isEqualToString:@"localhost"] && url.port.intValue == _port;
}

- (void)openOutside:(NSURL *)url {
    static NSSet *schemes;
    if (!schemes) schemes = [NSSet setWithObjects:@"http", @"https", @"mailto", @"tel", @"sms", nil];
    if (!url.scheme || ![schemes containsObject:url.scheme.lowercaseString] || !_active) return;
    [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    (void)webView;
    NSURL *url = action.request.URL;
    if (action.shouldPerformDownload) { decide(WKNavigationActionPolicyCancel); return; }
    // No target: a new window; createWebView decides. A frame inside the page: harmless.
    if (!action.targetFrame || !action.targetFrame.mainFrame || [self isPage:url] || [url.scheme isEqualToString:@"about"]) {
        decide(WKNavigationActionPolicyAllow);
        return;
    }
    decide(WKNavigationActionPolicyCancel);
    [self openOutside:url];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationResponse:(WKNavigationResponse *)response decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    (void)webView;
    NSInteger status = [response.response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response.response).statusCode : 200;
    if (response.forMainFrame && (status >= 400 || !response.canShowMIMEType)) {
        RSLogError("The page answers with status %ld", (long)status);
        decide(WKNavigationResponsePolicyCancel);
        [self fail:RSProblemNone];
        return;
    }
    decide(response.canShowMIMEType ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    (void)webView; (void)navigation;
    [self notJoined]; // a page that reloads itself says so again
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    if (![self isPage:webView.URL]) return;
    int attempt = _attempt;
    __weak RSRoomViewController *weakSelf = self;
    [webView evaluateJavaScript:@"!!document.getElementById('joinForm')" completionHandler:^(id result, NSError *error) {
        RSRoomViewController *me = weakSelf;
        if (!me || me->_closed || attempt != me->_attempt) return;
        if (!error && [result isKindOfClass:NSNumber.class] && ![result boolValue]) { [me fail:RSProblemNotSecure]; return; }
        [me pageIsThere];
    }];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)webView; (void)navigation;
    [self loadFailed:error];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)webView; (void)navigation;
    [self loadFailed:error];
}

- (void)loadFailed:(NSError *)error {
    // Replaced by a newer load, or stopped by the decisions above.
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) return;
    if ([error.domain isEqualToString:@"WebKitErrorDomain"] && error.code == 102) return;
    RSLogError("Loading failed: %{public}@ %ld", error.domain, (long)error.code);
    _pageReady = NO;
    if (_background) return; // enterForeground loads it again
    if (_overlay.hidden) [self start]; else [self findOut];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    (void)webView;
    RSLogError("The page's process was ended");
    if (_closed) return;
    _pageReady = NO;
    [self notJoined];
    if (_background || _failed) return;
    if (!_firstCrash || _firstCrash.timeIntervalSinceNow < -60) { _firstCrash = [NSDate date]; _crashes = 0; }
    if (++_crashes > 3) [self failWithTitle:@"The page stopped" text:@"It ended several times in a row. Close other apps, then try again." settings:NO];
    else [self start];
}

#pragma mark WKUIDelegate

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    (void)webView; (void)configuration; (void)features;
    // There is no second window on a phone. Links to elsewhere open in Safari.
    if (![self isPage:action.request.URL]) [self openOutside:action.request.URL];
    return nil;
}

- (void)webView:(WKWebView *)webView requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin initiatedByFrame:(WKFrameInfo *)frame
           type:(WKMediaCaptureType)type decisionHandler:(void (^)(WKPermissionDecision))decide {
    (void)webView;
    BOOL ours = frame.mainFrame && [origin.host isEqualToString:@"localhost"] && origin.port == _port;
    decide(ours && type == WKMediaCaptureTypeMicrophone ? WKPermissionDecisionGrant : WKPermissionDecisionDeny);
}

/// When it cannot be shown, the actions disappear with it, and so the question gets its default answer.
- (void)ask:(UIAlertController *)alert {
    if (_closed || !_active || self.presentedViewController || !self.view.window) return;
    [self presentViewController:alert animated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))done {
    (void)webView; (void)frame;
    RSAnswer *answer = [[RSAnswer alloc] initWithBlock:^(id value) { (void)value; done(); }];
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:nil message:message preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) { (void)a; [answer give:nil]; }]];
    [self ask:alert];
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))done {
    (void)webView; (void)frame;
    RSAnswer *answer = [[RSAnswer alloc] initWithBlock:^(id value) { done(value != nil); }];
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:nil message:message preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *a) { (void)a; [answer give:nil]; }]];
    [alert addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) { (void)a; [answer give:@YES]; }]];
    [self ask:alert];
}

- (void)webView:(WKWebView *)webView runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt defaultText:(NSString *)text initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSString *))done {
    (void)webView; (void)frame;
    RSAnswer *answer = [[RSAnswer alloc] initWithBlock:^(id value) { done(value); }];
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:nil message:prompt preferredStyle:UIAlertControllerStyleAlert];
    [alert addTextFieldWithConfigurationHandler:^(UITextField *field) { field.text = text; }];
    __weak UIAlertController *weakAlert = alert;
    [alert addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *a) { (void)a; [answer give:nil]; }]];
    [alert addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) { (void)a; [answer give:weakAlert.textFields.firstObject.text ?: @""]; }]];
    [self ask:alert];
}

#pragma mark Page and app

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)controller;
    WKSecurityOrigin *origin = message.frameInfo.securityOrigin;
    if (_closed || !message.frameInfo.mainFrame || ![origin.host isEqualToString:@"localhost"] || origin.port != _port) return;
    NSDictionary *body = message.body;
    if (![body isKindOfClass:NSDictionary.class]) return;
    NSString *t = body[@"t"];
    if (![t isKindOfClass:NSString.class]) return;

    if ([t isEqualToString:@"joined"]) {
        NSString *role = body[@"role"];
        _role = [role isKindOfClass:NSString.class] ? [role copy] : @"remote";
        _joined = YES;
        RSLog("Joined as %{public}@", _role);
        [self pageIsThere];
        [self updateAwake];
        if (capture().on) [self tell:@{@"t": @"capture", @"on": @YES}]; // it goes on when the page is loaded again
    } else if ([t isEqualToString:@"playing"]) {
        NSNumber *on = body[@"on"];
        _playing = [on isKindOfClass:NSNumber.class] && on.boolValue;
        if (_background && !self.staysAlive) [self stopTunnelSoon];
    } else if ([t isEqualToString:@"haptic"]) {
        NSString *kind = body[@"kind"];
        if ([kind isEqual:@"success"]) [[UINotificationFeedbackGenerator new] notificationOccurred:UINotificationFeedbackTypeSuccess];
        else if ([kind isEqual:@"warning"]) [[UINotificationFeedbackGenerator new] notificationOccurred:UINotificationFeedbackTypeWarning];
        else [[[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight] impactOccurred];
    } else if ([t isEqualToString:@"leave"]) [self askToLeave];
    else if ([t isEqualToString:@"capture"]) {
        NSNumber *on = body[@"on"];
        [self wantCapture:[on isKindOfClass:NSNumber.class] && on.boolValue];
    }
    else if ([t isEqualToString:@"micDenied"]) {
        __weak RSRoomViewController *weakSelf = self;
        later(0.7, ^{ [weakSelf microphoneRefused]; }); // the question of iOS is still going away
    }
}

- (void)tell:(NSDictionary *)detail {
    if (!_pageReady || _closed) return;
    NSData *json = [NSJSONSerialization dataWithJSONObject:detail options:0 error:nil];
    if (!json) return;
    NSString *text = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    [_web evaluateJavaScript:[NSString stringWithFormat:@"window.dispatchEvent(new CustomEvent('roomsync:app',{detail:%@}));0", text] completionHandler:nil];
}

- (void)microphoneRefused {
    AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (status != AVAuthorizationStatusDenied && status != AVAuthorizationStatusRestricted) return;
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"The microphone is off for RoomSync"
        message:@"RoomSync listens for a few test sounds to line up the music. Nothing is recorded or sent. Turn on Microphone in Settings."
        preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"Not now" style:UIAlertActionStyleCancel handler:nil]];
    [alert addAction:[UIAlertAction actionWithTitle:@"Open Settings" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) { (void)a; RSOpenSettings(); }]];
    [self ask:alert];
}

#pragma mark Certificate

- (void)roomsFound:(NSArray<RSRoom *> *)rooms {
    if (!_room.found || _closed) return;
    for (RSRoom *room in rooms) {
        if (!room.fingerprint || ![room.key isEqualToString:_room.key] || [room.fingerprint isEqualToString:_announced]) continue;
        RSLog("The host announces a new certificate");
        _announced = room.fingerprint;
        [_tunnel setFingerprint:room.fingerprint];
        [RSTrustStore rememberRoom:room fingerprint:room.fingerprint];
        if (_failed) [self tryAgain];
    }
}

- (void)tunnel:(RSTunnel *)tunnel sawIdentity:(NSString *)seen {
    if (_closed || tunnel != _tunnel || _asking) return;
    __weak RSRoomViewController *weakSelf = self;
    if (_announced) {
        // Its announcement counts. The new one is on its way, normally; if it does not come, say so.
        if ([seen isEqualToString:_announced]) return;
        NSString *before = _announced;
        later(15, ^{
            RSRoomViewController *me = weakSelf;
            if (me && !me->_closed && !me->_failed && !me->_background && [me->_announced isEqualToString:before]) [me checkIdentity];
        });
        return;
    }
    if (self.presentedViewController || !_active) return;
    _asking = YES;
    [self presentViewController:RSIdentityQuestion(_room.name, ^(BOOL trust) {
        RSRoomViewController *me = weakSelf;
        if (!me || me->_closed) return;
        me->_asking = NO;
        if (!trust) { [me leave]; return; }
        [RSTrustStore setFingerprint:seen forRoom:me->_room];
        [RSTrustStore rememberRoom:me->_room fingerprint:seen];
        [me->_tunnel setFingerprint:seen];
        if (me->_failed) [me tryAgain];
    }) animated:YES completion:nil];
}

/// The page is there but cannot reach its host. Covers it only when the certificate is really still another one.
- (void)checkIdentity {
    int attempt = _attempt;
    __weak RSRoomViewController *weakSelf = self;
    [_tunnel probeForSeconds:3 done:^(RSProblem problem, NSString *seen) {
        (void)seen;
        RSRoomViewController *me = weakSelf;
        if (me && !me->_closed && attempt == me->_attempt && !me->_failed && problem == RSProblemIdentity) [me fail:problem];
    }];
}

#pragma mark Being the host

- (void)hostChanged {
    if (_closed) return;
    RSHost *host = RSHost.shared;
    if (host.state == RSHostRunning && host.fingerprint) {
        // After a suspension or in another Wi-Fi it can be at another port and with another certificate. The page notices a short break.
        BOOL moved = host.port != _hostPort || ![host.fingerprint isEqualToString:_announced];
        if (moved) {
            RSLog("The room of this device has moved, port %d", host.port);
            _hostPort = host.port;
            _announced = host.fingerprint;
            [_tunnel setEndpoint:[RSRoom ownWithName:_room.name port:host.port fingerprint:host.fingerprint].endpoint];
            [_tunnel setFingerprint:host.fingerprint];
        }
        if (_hostDown || _hostRestarts || (moved && _failed)) {
            _hostDown = _hostRestarts = NO;
            [self tryAgain];
        }
    } else if (host.state == RSHostFailed && !_hostDown) [self hostStopped];
    [self updateAwake];
    if (host.hidden) [self tellHidden];
}

- (void)hostStopped {
    _hostDown = YES;
    _hostRestarts = NO;
    RSHost *host = RSHost.shared;
    [self failWithTitle:@"Your room has stopped" text:host.problem settings:NO];
    if (!host.finished) return;
    __weak RSRoomViewController *weakSelf = self;
    [_overlay showTitle:@"Your room has stopped" text:host.problem busy:NO first:@"Back" action:^{ [weakSelf leave]; } second:nil action:nil];
}

/// hostChanged goes on from here.
- (void)restartHost {
    if (RSHost.shared.finished) { [self hostStopped]; return; }
    ++_attempt;
    _failed = _hostDown = NO;
    _pageReady = NO;
    _hostRestarts = YES;
    __weak RSRoomViewController *weakSelf = self;
    [self cover];
    [_overlay showTitle:@"Starting your room" text:nil busy:YES first:@"Cancel" action:^{ [weakSelf leave]; } second:nil action:nil];
    [RSHost.shared start];
}

/// A hint, once, and no more: the room works all the same.
- (void)tellHidden {
    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    if (!_joined || [defaults boolForKey:kToldHidden]) return;
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Other iPhones do not see your room"
        message:@"Local Network is off for RoomSync. Your friends can still join with the QR code or the address. To let them find the room by itself, turn on Local Network in Settings."
        preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"Not now" style:UIAlertActionStyleCancel handler:nil]];
    [alert addAction:[UIAlertAction actionWithTitle:@"Open Settings" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) { (void)a; RSOpenSettings(); }]];
    [self ask:alert];
    if (self.presentedViewController == alert) [defaults setBool:YES forKey:kToldHidden];
}

#pragma mark The sound of this iPhone's other apps

// Its way to the room leads through the tunnel of this app. So while it runs, the app stays alive behind the music app and
// keeps the tunnel open, whatever this iPhone's role is and whoever the host is. The page may sleep meanwhile.

- (void)listenToCapture {
    if (!RSCapture.available) return;
    __weak RSRoomViewController *weakSelf = self;
    capture().onChange = ^(BOOL on, NSString *message) { [weakSelf captureIs:on message:message]; };
    if (capture().on) [self captureIs:YES message:nil];
}

- (void)wantCapture:(BOOL)on {
    if (!RSCapture.available) return;
    int run = ++_captureRun;
    if (!on) {
        [capture() stop];
        if (!capture().on) [RSSilence.shared want:NO because:RSSilenceCapture];
        return;
    }
    if (capture().on) { [self captureIs:YES message:nil]; return; }
    // From now on already: people start it and are in the music app before the word that it runs has arrived here, and a
    // stopped app would never hear it. iOS does not tell when they close the picker instead; then this ends by itself.
    [RSSilence.shared want:YES because:RSSilenceCapture];
    [capture() startFrom:self.view];
    __weak RSRoomViewController *weakSelf = self;
    later(kPickSeconds, ^{
        RSRoomViewController *me = weakSelf;
        if (me && !me->_closed && run == me->_captureRun && !capture().on) [RSSilence.shared want:NO because:RSSilenceCapture];
    });
}

- (void)captureIs:(BOOL)on message:(NSString *)message {
    if (_closed) return;
    ++_captureRun;
    [RSSilence.shared want:on because:RSSilenceCapture];
    [self tell:@{@"t": @"capture", @"on": on ? @YES : @NO}];
    [self updateAwake];
    if (on) _captureText = nil;
    if (message) _captureText = [message copy];
    [self tellCapture];
}

- (void)tellCapture {
    if (!_captureText) return;
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:[NSString stringWithFormat:@"The sound of this %@", UIDevice.currentDevice.model]
        message:_captureText preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:nil]];
    [self ask:alert];
    if (self.presentedViewController == alert) _captureText = nil; // otherwise becomeActive tries again
}

/// It ends with the room.
- (void)endCapture {
    ++_captureRun;
    if (!RSCapture.available) return;
    capture().onChange = nil;
    [capture() stop];
    [RSSilence.shared want:NO because:RSSilenceCapture];
}

#pragma mark Life cycle

/// iOS lets the app go on without the screen: the page plays, or RSSilence does.
- (BOOL)staysAlive { return _playing || RSSilence.shared.alive; }

- (void)aliveChanged {
    if (_closed || !_background) return;
    if (!self.staysAlive) { [self sleepTunnel]; return; } // iOS is about to stop the app
    if (!_asleep) return;
    _asleep = NO;
    [_tunnel open:^(uint16_t port) { RSLog("The tunnel is back, port %d", port); }];
}

- (void)sleepTunnel {
    _asleep = YES;
    [_tunnel suspend];
}

- (void)resignActive {
    _active = NO;
    _wasInactive = YES;
    [self wake];
}

- (void)becomeActive {
    _active = YES;
    _lastTouch = NSProcessInfo.processInfo.systemUptime;
    [self updateAwake];
    // Siri, a call or an alarm may have taken the sound. The page starts it again if it stands still.
    if (_wasInactive && !_inCall) [self tell:@{@"t": @"resumed"}];
    _wasInactive = NO;
    [self tellCapture];
}

- (void)enterBackground {
    _background = YES;
    [self wake];
    UIApplication.sharedApplication.idleTimerDisabled = NO;
    [self tell:@{@"t": @"background"}];
    if (!self.staysAlive) [self stopTunnelSoon];
}

/// A stopped app must not hold connections: the other sides would wait for it. The page first gets a moment to say goodbye.
- (void)stopTunnelSoon {
    int run = ++_backgroundRun;
    UIApplication *app = UIApplication.sharedApplication;
    __block UIBackgroundTaskIdentifier task = UIBackgroundTaskInvalid;
    dispatch_block_t finish = ^{
        if (task == UIBackgroundTaskInvalid) return;
        [app endBackgroundTask:task];
        task = UIBackgroundTaskInvalid;
    };
    task = [app beginBackgroundTaskWithName:@"Close connections" expirationHandler:finish];
    __weak RSRoomViewController *weakSelf = self;
    later(0.6, ^{
        RSRoomViewController *me = weakSelf;
        if (me && run == me->_backgroundRun && me->_background && !me.staysAlive) [me sleepTunnel];
        later(0.5, finish);
    });
}

- (void)enterForeground {
    if (_closed) return;
    _background = _asleep = NO;
    ++_backgroundRun;
    [self updateAwake];
    if (_failed || !_pageReady) { [self tryAgain]; return; }
    int attempt = _attempt;
    __weak RSRoomViewController *weakSelf = self;
    [_tunnel open:^(uint16_t port) {
        RSRoomViewController *me = weakSelf;
        if (!me || me->_closed || attempt != me->_attempt) return;
        if (!port) { [me noPort]; return; }
        if (port != me->_port || !me->_pageReady) { [me tryAgain]; return; }
        [me tell:@{@"t": @"foreground"}];
    }];
}

#pragma mark Sound

// WebKit plays and records in a process of its own, with its own audio session; the page chooses the kind of session.
// The app only passes on what it notices. An event too many does no harm.

- (void)interruption:(NSNotification *)note {
    AVAudioSessionInterruptionType type = [note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
    dispatch_async(dispatch_get_main_queue(), ^{ [self tell:@{@"t": type == AVAudioSessionInterruptionTypeBegan ? @"interrupted" : @"resumed"}]; });
}

- (void)mediaReset:(NSNotification *)note {
    (void)note;
    dispatch_async(dispatch_get_main_queue(), ^{ [self tell:@{@"t": @"resumed"}]; });
}

- (void)routeChange:(NSNotification *)note {
    (void)note;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSString *port = AVAudioSession.sharedInstance.currentRoute.outputs.firstObject.portType ?: @"";
        [self tell:@{@"t": @"route", @"output": port}];
    });
}

- (void)callObserver:(CXCallObserver *)observer callChanged:(CXCall *)changed {
    (void)changed;
    BOOL now = NO;
    for (CXCall *call in observer.calls) if (!call.hasEnded) now = YES;
    if (now == _inCall) return;
    _inCall = now;
    if (now) { [self tell:@{@"t": @"interrupted"}]; return; }
    __weak RSRoomViewController *weakSelf = self;
    later(0.8, ^{ // the phone part needs a moment to let go of the speaker
        RSRoomViewController *me = weakSelf;
        if (me && !me->_inCall) [me tell:@{@"t": @"resumed"}];
    });
}

#pragma mark Staying awake

- (void)notJoined {
    _joined = NO;
    _playing = NO;
    _role = nil;
    [self updateAwake];
}

- (void)updateAwake {
    // Everybody hears the host, and a source too, so these stay awake whatever their role is.
    BOOL stay = !_background && !_closed && (_room.own ? RSHost.shared.state != RSHostFailed
        : (_joined && RSCapture.available && capture().on) || (_joined && ([_role isEqualToString:@"speaker"] || [_role isEqualToString:@"listener"])));
    UIApplication.sharedApplication.idleTimerDisabled = stay;
    if (!stay) {
        [_dimTimer invalidate];
        _dimTimer = nil;
        [self wake];
    } else if (!_dimTimer) {
        _lastTouch = NSProcessInfo.processInfo.systemUptime;
        __weak RSRoomViewController *weakSelf = self;
        _dimTimer = [NSTimer scheduledTimerWithTimeInterval:5 repeats:YES block:^(NSTimer *timer) {
            (void)timer;
            RSRoomViewController *me = weakSelf;
            if (me && NSProcessInfo.processInfo.systemUptime - me->_lastTouch >= kDimAfter) [me dim];
        }];
    }
}

- (void)keyboardShows:(NSNotification *)note { (void)note; _keyboard = YES; }
- (void)keyboardHides:(NSNotification *)note { (void)note; _keyboard = NO; [self touched]; }

- (void)touched {
    _lastTouch = NSProcessInfo.processInfo.systemUptime;
    [self wake];
}

- (void)dim {
    if (_dimmed || !_active || _keyboard || !_overlay.hidden || self.presentedViewController || UIAccessibilityIsVoiceOverRunning()) return;
    UIScreen *screen = self.view.window.windowScene.screen;
    if (!screen) return;
    _dimmed = YES;
    if (!_dark) {
        _dark = [[UIView alloc] initWithFrame:self.view.bounds];
        _dark.backgroundColor = UIColor.blackColor;
        _dark.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    }
    // It lies over the page, so the touch that brings the light back presses nothing.
    _dark.alpha = 0;
    _dark.frame = self.view.bounds;
    [self.view addSubview:_dark];
    _brightness = screen.brightness;
    screen.brightness = MIN(_brightness, 0.05);
    _dimBrightness = screen.brightness;
    [self setNeedsUpdateOfHomeIndicatorAutoHidden];
    UIView *dark = _dark;
    [UIView animateWithDuration:1.2 delay:0 options:UIViewAnimationOptionAllowUserInteraction animations:^{ dark.alpha = 0.7; } completion:nil];
}

- (void)wake {
    if (!_dimmed) return;
    _dimmed = NO;
    UIScreen *screen = self.view.window.windowScene.screen;
    // Unless somebody has changed it meanwhile.
    if (fabs(screen.brightness - _dimBrightness) < 0.08) screen.brightness = _brightness;
    [self setNeedsUpdateOfHomeIndicatorAutoHidden];
    UIView *dark = _dark;
    _dark = nil;
    [UIView animateWithDuration:0.2 delay:0 options:UIViewAnimationOptionBeginFromCurrentState animations:^{ dark.alpha = 0; } completion:^(BOOL done) { (void)done; [dark removeFromSuperview]; }];
}
@end
