#import "RSHost.h"
#import "RSAddress.h"
#import "RSAnnouncer.h"
#import "RSLog.h"
#import "RSSilence.h"
#import <UIKit/UIKit.h>
#import <fcntl.h>
#import <pthread.h>
#if __has_include(<NodeMobile/NodeMobile.h>)
#import <NodeMobile/NodeMobile.h>
#else
extern int node_start(int argc, char *argv[]); // so that this compiles without the framework; linking needs it
#endif

// Threads
// - "Node": node_start stays in there as long as the app lives. When Node crashes or calls exit, the whole app ends with it.
// - "Lines": waits for what Node writes, takes it apart and hands it to the main queue.
// - Everything else is on the main queue. Writing never waits: a pipe that is full loses the message, and the timeouts notice.

static NSString *const kName = @"hostName";
static NSString *const kHostedLast = @"hostedLast";
static NSString *const kTrying = @"hostStarting"; // still there at the next launch: starting it ended the app
static NSString *const kOwn = @"ownCertificates";
static const size_t kNameBytes = 63;

/// Goes on while the phone sleeps, unlike systemUptime.
static NSTimeInterval now(void) { return (NSTimeInterval)clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / NSEC_PER_SEC; }

static NSURL *dataFolder(void) {
    return [[NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject URLByAppendingPathComponent:@"RoomSync" isDirectory:YES];
}
static NSURL *musicFolder(void) {
    return [[NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject URLByAppendingPathComponent:@"Music" isDirectory:YES];
}

static BOOL makeFolder(NSURL *folder, NSError **error) {
    // Readable while the phone is locked, once it has been unlocked after switching on. Files made inside get the same.
    NSDictionary *protection = @{NSFileProtectionKey: NSFileProtectionCompleteUntilFirstUserAuthentication};
    return [NSFileManager.defaultManager createDirectoryAtURL:folder withIntermediateDirectories:YES attributes:protection error:error];
}

@interface RSHost ()
- (void)said:(NSDictionary *)message;
- (void)nodeEnded:(int)code;
@end

#pragma mark Threads

typedef struct { int count; char **values; } Arguments;

static void *runNode(void *context) {
    Arguments *arguments = context;
    pthread_setname_np("Node");
    int code = node_start(arguments->count, arguments->values); // the arguments stay: Node may look at them at any time
    dispatch_async(dispatch_get_main_queue(), ^{ [RSHost.shared nodeEnded:code]; });
    return NULL;
}

/// Node wants all arguments in one piece of memory, one after the other.
static Arguments *argumentsOf(NSArray<NSString *> *list) {
    size_t bytes = 0;
    for (NSString *item in list) bytes += strlen(item.UTF8String) + 1;
    Arguments *arguments = calloc(1, sizeof *arguments);
    char **values = calloc(list.count + 1, sizeof *values), *next = calloc(bytes, 1);
    if (!arguments || !values || !next) { free(arguments); free(values); free(next); return NULL; }
    for (NSString *item in list) {
        size_t size = strlen(item.UTF8String) + 1;
        memcpy(next, item.UTF8String, size);
        values[arguments->count++] = next;
        next += size;
    }
    arguments->values = values;
    return arguments;
}

static void gotLine(const char *text, size_t length, void *context) {
    (void)context;
    @autoreleasepool {
        NSDictionary *message = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:text length:length] options:0 error:nil];
        NSString *t = [message isKindOfClass:NSDictionary.class] ? message[@"t"] : nil;
        if (![t isKindOfClass:NSString.class]) { RSLogError("Node: a line that is no message, %zu bytes", length); return; }
        if ([t isEqualToString:@"log"]) {
            NSString *line = message[@"line"];
            if ([line isKindOfClass:NSString.class]) RSLog("Node: %{public}@", line);
            return;
        }
        dispatch_async(dispatch_get_main_queue(), ^{ [RSHost.shared said:message]; });
    }
}

static void *readLines(void *context) {
    int from = (int)(intptr_t)context;
    pthread_setname_np("Lines");
    RSLines lines = {0};
    static char bytes[16 * 1024]; // there is only one such thread
    for (;;) {
        ssize_t count = read(from, bytes, sizeof bytes);
        if (count > 0) RSLinesAdd(&lines, bytes, (size_t)count, gotLine, NULL);
        else if (count == 0 || errno != EINTR) break;
    }
    // Node has closed its end, which it only does when it ends. The other thread, or the timeouts, say what that means.
    RSLogError("Node says nothing more: %d", errno);
    RSLinesFree(&lines);
    close(from);
    return NULL;
}

static BOOL runThread(void *(*body)(void *), void *context, size_t stack) {
    pthread_attr_t how;
    pthread_t thread;
    if (pthread_attr_init(&how)) return NO;
    pthread_attr_setdetachstate(&how, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&how, stack);
    pthread_attr_set_qos_class_np(&how, QOS_CLASS_USER_INITIATED, 0); // everybody's clock depends on quick answers
    int error = pthread_create(&thread, &how, body, context);
    pthread_attr_destroy(&how);
    return error == 0;
}

@implementation RSHost {
    RSHostMachine _machine;
    int _toNode;
    RSAnnouncer *_announcer;
    dispatch_source_t _ticks;
    NSTimeInterval _lastTick;
    NSTimeInterval _wokenAt;
    BOOL _telling;
    NSString *_message; // from Node, about the last error
}

#pragma mark Settings

+ (RSHost *)shared {
    static RSHost *shared;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ shared = [RSHost new]; });
    return shared;
}

+ (NSString *)roomName {
    return [NSUserDefaults.standardUserDefaults stringForKey:kName] ?: UIDevice.currentDevice.model;
}

+ (void)setRoomName:(NSString *)name {
    NSArray *words = [[name ?: @"" componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"length > 0"]];
    NSString *clean = [[words componentsJoinedByString:@" "] stringByTrimmingCharactersInSet:NSCharacterSet.controlCharacterSet];
    while (strlen(clean.UTF8String) > kNameBytes) clean = [clean substringToIndex:[clean rangeOfComposedCharacterSequenceAtIndex:clean.length - 1].location]; // whole emoji only
    if (clean.length) [NSUserDefaults.standardUserDefaults setObject:clean forKey:kName];
    else [NSUserDefaults.standardUserDefaults removeObjectForKey:kName];
}

+ (BOOL)hostedLast {
    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    return [defaults boolForKey:kHostedLast] && ![defaults boolForKey:kTrying];
}
+ (void)setHostedLast:(BOOL)last { [NSUserDefaults.standardUserDefaults setBool:last forKey:kHostedLast]; }

+ (void)prepareFolders {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ makeFolder(musicFolder(), nil); });
}

- (instancetype)init {
    if ((self = [super init])) {
        _toNode = -1;
        _announcer = [RSAnnouncer new];
        __weak RSHost *weakSelf = self;
        _announcer.onChange = ^{ [weakSelf changed]; };
    }
    return self;
}

- (RSHostState)state { return _machine.state; }
- (BOOL)finished { return _machine.dead; }
- (BOOL)hidden { return _announcer.denied; }

/// Afterwards and once for several changes: whoever listens may start and stop without getting in the way of what goes on here.
- (void)changed {
    if (_telling) return;
    _telling = YES;
    dispatch_async(dispatch_get_main_queue(), ^{
        self->_telling = NO;
        if (self->_onChange) self->_onChange();
    });
}

- (BOOL)isOwnRoom:(NSString *)name fingerprint:(NSString *)fingerprint {
    if (fingerprint) return [[NSUserDefaults.standardUserDefaults stringArrayForKey:kOwn] containsObject:fingerprint];
    return [_announcer.name isEqualToString:name];
}

/// Also those from before: the network remembers old announcements for a while.
- (void)rememberOwn:(NSString *)fingerprint {
    NSArray *own = [NSUserDefaults.standardUserDefaults stringArrayForKey:kOwn] ?: @[];
    if ([own.lastObject isEqualToString:fingerprint]) return;
    NSMutableArray *all = [own mutableCopy];
    [all removeObject:fingerprint];
    [all addObject:fingerprint];
    if (all.count > 20) [all removeObjectsInRange:NSMakeRange(0, all.count - 20)];
    [NSUserDefaults.standardUserDefaults setObject:all forKey:kOwn];
}

#pragma mark For the screens

- (void)start { [self step:RSHostWantStart]; }
- (void)stop { [self step:RSHostWantStop]; }

- (void)wake {
    if (_machine.state == RSHostOff || _machine.state == RSHostFailed) return;
    _lastTick = now();
    if (_machine.waking && _lastTick - _wokenAt < 3) return; // the return to the screen and the standstill, both noticed
    _wokenAt = _lastTick;
    [self announceAnew:YES];
    [self step:RSHostWantWake];
}

#pragma mark State

- (void)step:(RSHostEvent)event {
    RSHostState before = _machine.state;
    BOOL waking = _machine.waking;
    unsigned todo = RSHostStep(&_machine, event);
    RSHostState state = _machine.state;
    if (event != RSHostTick || todo) RSLog("Host: event %d, state %d -> %d, action %u", (int)event, (int)before, (int)state, todo);

    if (state == RSHostFailed && (before != RSHostFailed || event == RSHostWantStart)) {
        _problem = _machine.dead ? @"Close RoomSync and open it again."
            : event == RSHostSaysError && _message ? _message
            : todo & RSHostTimedOut && !_machine.ready ? @"It takes too long. Close RoomSync and open it again. If that does not help, restart this device."
            : @"The room does not answer any more. Try again. If that does not help, close RoomSync and open it again.";
    }
    if (state == RSHostRunning && before != RSHostRunning) RSHost.hostedLast = YES;
    if (before == RSHostStarting && state != RSHostStarting) [NSUserDefaults.standardUserDefaults removeObjectForKey:kTrying];

    if (state == RSHostRunning) [self announceAnew:NO]; else if (state != before && state != RSHostStarting) [_announcer stop];
    if (state != before) [RSSilence.shared want:state == RSHostStarting || state == RSHostRunning because:RSSilenceHost];
    [self tick:state == RSHostStarting || state == RSHostRunning || state == RSHostStopping];

    if (todo & RSHostDoStop) [self send:@"stop"];
    if (todo & RSHostDoStart) [self send:@"start"];
    if (todo & RSHostDoWake) [self send:@"wake"];
    if (todo & RSHostDoLaunch) [self launch];
    if (state != before || waking != _machine.waking || event == RSHostSaysRunning) [self changed];
}

- (void)announceAnew:(BOOL)anew {
    if (_machine.state == RSHostRunning && _fingerprint) [_announcer announce:RSHost.roomName port:_port fingerprint:_fingerprint anew:anew];
}

- (void)tick:(BOOL)on {
    if (on == (_ticks != nil)) return;
    if (!on) {
        dispatch_source_cancel(_ticks);
        _ticks = nil;
        return;
    }
    _lastTick = now();
    _ticks = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(_ticks, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), NSEC_PER_SEC, NSEC_PER_SEC / 5);
    __weak RSHost *weakSelf = self;
    dispatch_source_set_event_handler(_ticks, ^{ [weakSelf tick]; });
    dispatch_resume(_ticks);
}

- (void)tick {
    if (!_ticks) return;
    NSTimeInterval gap = now() - _lastTick;
    _lastTick += gap;
    if (gap > 5) {
        // iOS had stopped the app, and nobody else may notice: it can also go on without coming to the screen.
        RSLogError("The app stood still for %.0f s", gap);
        [self wake];
        return;
    }
    [self step:RSHostTick];
}

#pragma mark Node

- (void)said:(NSDictionary *)message {
    NSString *t = message[@"t"];
    if ([t isEqualToString:@"ready"]) [self step:RSHostSaysReady];
    else if ([t isEqualToString:@"running"]) {
        NSNumber *port = message[@"port"];
        NSString *text = message[@"fp"];
        char fingerprint[RS_FINGERPRINT_LEN + 1];
        if (![port isKindOfClass:NSNumber.class] || port.integerValue < 1 || port.integerValue > UINT16_MAX || ![text isKindOfClass:NSString.class]
            || !text.UTF8String || !RSFingerprintNormalize(text.UTF8String, strlen(text.UTF8String), fingerprint)) {
            RSLogError("Node runs, but does not say where");
            _message = nil;
            [self step:RSHostSaysError];
            return;
        }
        _port = port.unsignedShortValue;
        _fingerprint = @(fingerprint);
        [self rememberOwn:_fingerprint];
        [self step:RSHostSaysRunning];
    } else if ([t isEqualToString:@"stopped"]) [self step:RSHostSaysStopped];
    else if ([t isEqualToString:@"error"]) {
        NSString *text = message[@"message"];
        _message = [text isKindOfClass:NSString.class] && text.length ? [text copy] : nil;
        RSLogError("Node: error %{public}@", message[@"code"]);
        [self step:RSHostSaysError];
    } else if ([t isEqualToString:@"clients"]) {
        NSNumber *n = message[@"n"];
        _clients = [n isKindOfClass:NSNumber.class] ? MAX(0, n.integerValue) : 0;
        [self changed];
    }
}

- (void)nodeEnded:(int)code {
    RSLogError("Node has ended: %d", code);
    [self step:RSHostEnded];
}

- (void)send:(NSString *)t {
    NSString *line = [NSString stringWithFormat:@"{\"t\":\"%@\"}\n", t];
    const char *bytes = line.UTF8String;
    size_t length = strlen(bytes);
    ssize_t written;
    do written = _toNode < 0 ? -1 : write(_toNode, bytes, length); while (written < 0 && _toNode >= 0 && errno == EINTR);
    if (written != (ssize_t)length) RSLogError("Node does not take \"%{public}@\": %d", t, errno); // the answer will be overdue
}

/// Once per process.
- (void)launch {
    [NSUserDefaults.standardUserDefaults setBool:YES forKey:kTrying];
    NSString *problem = [self launchNode];
    if (!problem) return;
    // Nothing of it is running, so it may be tried again.
    _machine.launched = false;
    _message = problem;
    dispatch_async(dispatch_get_main_queue(), ^{ if (!self->_machine.launched) [self step:RSHostSaysError]; });
}

/// nil = it is on its way.
- (NSString *)launchNode {
    NSString *program = [NSBundle.mainBundle pathForResource:@"phone-host" ofType:@"js" inDirectory:@"Server"];
    if (!program) {
        RSLogError("There is no Server folder in the app");
        return @"This copy of RoomSync cannot be the host. Install it again with “Install on iPhone.command”.";
    }
    NSError *error = nil;
    NSURL *data = dataFolder(), *music = musicFolder();
    if (!makeFolder(data, &error) || !makeFolder(music, &error)) {
        RSLogError("Folders: %{public}@", error);
        return @"RoomSync cannot save anything on this device. Is it full? Make some space, then try again.";
    }
    [data setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil]; // made anew when it is missing

    signal(SIGPIPE, SIG_IGN); // a closed pipe or connection is an error to handle, not the end of the app
    int spare;
    while ((spare = open("/dev/null", O_RDWR)) >= 0 && spare < 3) { } // 0, 1 and 2 must not become our pipes
    if (spare >= 0) close(spare);
    int in[2], out[2];
    if (pipe(in)) return @"Close RoomSync and open it again.";
    if (pipe(out)) { close(in[0]); close(in[1]); return @"Close RoomSync and open it again."; }
    fcntl(in[1], F_SETFL, O_NONBLOCK);

    setenv("HOME", NSHomeDirectory().fileSystemRepresentation, 1);
    setenv("TMPDIR", NSTemporaryDirectory().fileSystemRepresentation, 1);
    Arguments *arguments = argumentsOf(@[@"node", @"--jitless", @"--no-experimental-fetch", program, // iOS gives no executable memory
        [NSString stringWithFormat:@"--in=%d", in[0]], [NSString stringWithFormat:@"--out=%d", out[1]],
        [@"--data=" stringByAppendingString:data.path], [@"--music=" stringByAppendingString:music.path],
        [@"--name=" stringByAppendingString:RSHost.roomName]]);
    BOOL reads = arguments && runThread(readLines, (void *)(intptr_t)out[0], 512 * 1024);
    if (!reads || !runThread(runNode, arguments, 8 * 1024 * 1024)) {
        RSLogError("No thread for Node: %d", errno);
        close(in[0]);
        close(in[1]);
        close(out[1]); // which ends the thread that reads, and that closes the fourth
        if (!reads) close(out[0]);
        return @"This device has no room for the host right now. Close other apps, then try again.";
    }
    _toNode = in[1];
    return nil;
}
@end
