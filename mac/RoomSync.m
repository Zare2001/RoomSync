// RoomSync as a Mac app: starts the server (server.js in the RoomSync folder) without a Terminal window, opens the page,
// and sits in the Dock and the menu bar. It holds no copy of RoomSync itself, so an updated folder needs no new app.
//
// Built on this Mac by "Install on Mac.command". The server is a child process (Contents/Helpers/node). It talks in lines
// of JSON on its standard output (lib/app-link.js) and stops when its standard input closes.
#import <AppKit/AppKit.h>
#import <ServiceManagement/ServiceManagement.h>
#import <SystemConfiguration/SystemConfiguration.h>
#import <arpa/inet.h>
#import <dns_sd.h>
#import <ifaddrs.h>
#import <net/if.h>

static NSString *const kFolder = @"folder";     // where RoomSync is, if it was moved after the installation
static NSString *const kWindow = @"ownWindow";  // a Chrome window without tabs, instead of a tab in the usual browser
static NSString *const kPageOpen = @"pageOpen"; // the page was open when the app ended: it comes back by itself
static NSString *const kChrome = @"com.google.Chrome";
static const int kPort = 8443;                  // the usual one of server.js

typedef NS_ENUM(NSInteger, RSState) { RSStarting, RSRunning, RSStopped };

// ---------- the log: data/mac-app.log ----------

@interface RSLog : NSObject
@property (nonatomic, copy, nullable) NSString *file;
- (void)line:(NSString *)text;
@end

@implementation RSLog {
    NSISO8601DateFormatter *_stamp;
    NSMutableString *_early; // before the folder is known
}

- (instancetype)init {
    if ((self = [super init])) { _stamp = [NSISO8601DateFormatter new]; _early = [NSMutableString new]; }
    return self;
}

- (void)line:(NSString *)text {
    NSString *line = [NSString stringWithFormat:@"%@ %@\n", [_stamp stringFromDate:NSDate.date], text];
    if (!_file) { [_early appendString:line]; return; }
    if (_early.length) { line = [_early stringByAppendingString:line]; [_early setString:@""]; }
    NSFileManager *files = NSFileManager.defaultManager;
    if ([[files attributesOfItemAtPath:_file error:NULL] fileSize] > 256 * 1024) {
        NSString *old = [_file stringByAppendingString:@".1"];
        [files removeItemAtPath:old error:NULL];
        [files moveItemAtPath:_file toPath:old error:NULL];
    }
    if (![files fileExistsAtPath:_file]) [files createFileAtPath:_file contents:nil attributes:@{NSFilePosixPermissions : @0600}];
    NSFileHandle *h = [NSFileHandle fileHandleForWritingAtPath:_file];
    [h seekToEndReturningOffset:NULL error:NULL];
    [h writeData:[line dataUsingEncoding:NSUTF8StringEncoding] error:NULL];
    [h closeAndReturnError:NULL];
}
@end

// ---------- telling iPhones that a room is here ----------

/// The app does this and not the server, so that macOS asks its question about the local network once, in the app's name,
/// and so that it can be tried again when the answer comes later. Main queue only.
@interface RSAnnouncer : NSObject
- (void)announcePort:(uint16_t)port fingerprint:(NSString *)fingerprint;
- (void)stop;
@property (nonatomic, copy) void (^log)(NSString *);
@end

@implementation RSAnnouncer {
    DNSServiceRef _service;
    int _run;
    uint16_t _port;
    NSString *_fingerprint;
}

static void DNSSD_API registered(DNSServiceRef service, DNSServiceFlags flags, DNSServiceErrorType error, const char *name,
                                 const char *type, const char *domain, void *context) {
    (void)type; (void)domain;
    RSAnnouncer *me = (__bridge RSAnnouncer *)context;
    if (me->_service != service) return;
    if (error != kDNSServiceErr_NoError) { [me failed:error]; return; }
    if (flags & kDNSServiceFlagsAdd) me.log([NSString stringWithFormat:@"announced as \"%s\"", name ?: ""]);
}

- (void)announcePort:(uint16_t)port fingerprint:(NSString *)fingerprint {
    if (_service && port == _port && [fingerprint isEqualToString:_fingerprint]) return;
    _port = port;
    _fingerprint = [fingerprint copy];
    [self announce];
}

- (void)stop {
    ++_run;
    if (_service) DNSServiceRefDeallocate(_service);
    _service = NULL;
}

- (void)announce {
    [self stop];
    NSString *name = CFBridgingRelease(SCDynamicStoreCopyComputerName(NULL, NULL)) ?: @"RoomSync";
    while ([name lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 63) // Bonjour's limit
        name = [name substringToIndex:[name rangeOfComposedCharacterSequenceAtIndex:name.length - 1].location];
    const char *fingerprint = _fingerprint.UTF8String;
    TXTRecordRef text;
    TXTRecordCreate(&text, 0, NULL);
    DNSServiceErrorType error = TXTRecordSetValue(&text, "v", 1, "1");
    if (!error) error = TXTRecordSetValue(&text, "fp", (uint8_t)strlen(fingerprint), fingerprint);
    if (!error) error = DNSServiceRegister(&_service, 0, kDNSServiceInterfaceIndexAny, name.UTF8String, "_roomsync._tcp", "local.", NULL,
                                           htons(_port), TXTRecordGetLength(&text), TXTRecordGetBytesPtr(&text), registered, (__bridge void *)self);
    TXTRecordDeallocate(&text);
    if (error) { _service = NULL; [self failed:error]; return; }
    error = DNSServiceSetDispatchQueue(_service, dispatch_get_main_queue());
    if (error) [self failed:error];
}

- (void)failed:(DNSServiceErrorType)error {
    _log([NSString stringWithFormat:@"not announced: error %d%@", (int)error, error == kDNSServiceErr_PolicyDenied ? @" (the local network is not allowed)" : @""]);
    [self stop];
    int run = _run;
    __weak RSAnnouncer *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        RSAnnouncer *me = weakSelf;
        if (me && run == me->_run) [me announce];
    });
}
@end

/// What a tool prints, or nil. Not on the main queue: it waits.
static NSString *outputOf(NSString *tool, NSArray<NSString *> *arguments) {
    NSTask *task = [NSTask new];
    NSPipe *pipe = [NSPipe pipe];
    task.executableURL = [NSURL fileURLWithPath:tool];
    task.arguments = arguments;
    task.standardOutput = pipe;
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
    if (![task launchAndReturnError:NULL]) return nil;
    NSData *data = [pipe.fileHandleForReading readDataToEndOfFileAndReturnError:NULL];
    [task waitUntilExit];
    return data.length ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
}

// ---------- rooms of others ----------

/// A room that another Mac or an iPhone hosts in the same network.
@interface RSRoom : NSObject
@property (nonatomic, copy) NSString *name, *url;
@property (nonatomic, copy, nullable) NSString *fingerprint;
@end
@implementation RSRoom
@end

/// One announcement, on its way to an address.
@interface RSSighting : NSObject
@end
@implementation RSSighting {
@public
    DNSServiceRef resolve, lookup;
    NSString *name, *fingerprint, *address;
    uint16_t port;
    __weak id finder;
}
- (void)drop {
    if (lookup) DNSServiceRefDeallocate(lookup);
    if (resolve) DNSServiceRefDeallocate(resolve);
    lookup = resolve = NULL;
}
@end

/// Finds rooms by their announcement and, since those do not always get through on an iPhone's own hotspot, by asking the
/// iPhone there. Main queue only.
@interface RSFinder : NSObject
@property (nonatomic, readonly) NSArray<RSRoom *> *rooms;
@property (nonatomic, copy) void (^log)(NSString *);
- (void)start;
@end

@implementation RSFinder {
    DNSServiceRef _browse;
    NSMutableDictionary<NSString *, RSSighting *> *_seen;
    RSRoom *_hotspot;
    BOOL _asking;
    NSTimer *_timer;
}

- (void)start {
    _seen = [NSMutableDictionary new];
    [self browse];
    [self askHotspot];
    _timer = [NSTimer timerWithTimeInterval:8 target:self selector:@selector(askHotspot) userInfo:nil repeats:YES];
    _timer.tolerance = 2;
    [NSRunLoop.mainRunLoop addTimer:_timer forMode:NSRunLoopCommonModes];
}

/// The Wi-Fi comes first. An address that starts with 169.254 is usually the USB cable of an iPhone, and gone when it is pulled out.
static int distance(NSString *url) { return [url hasPrefix:@"https://127."] ? 2 : [url hasPrefix:@"https://169.254."] ? 1 : 0; }

- (NSArray<RSRoom *> *)rooms {
    NSMutableDictionary<NSString *, RSRoom *> *found = [NSMutableDictionary new]; // by address: one room can be seen on two interfaces
    if (_hotspot) found[_hotspot.url] = _hotspot;
    for (RSSighting *s in _seen.allValues) {
        if (!s->address || !s->port) continue;
        RSRoom *room = [RSRoom new];
        room.name = s->name;
        room.fingerprint = s->fingerprint;
        room.url = [NSString stringWithFormat:@"https://%@:%d", s->address, s->port];
        found[room.url] = room;
    }
    NSMutableDictionary<NSString *, RSRoom *> *once = [NSMutableDictionary new]; // and at two addresses
    for (RSRoom *room in found.allValues) {
        NSString *key = room.fingerprint ?: room.url;
        RSRoom *other = once[key];
        int a = distance(room.url), b = distance(other.url);
        if (!other || a < b || (a == b && [room.url compare:other.url] == NSOrderedAscending)) once[key] = room;
    }
    return [once.allValues sortedArrayUsingComparator:^(RSRoom *a, RSRoom *b) { return [a.name localizedStandardCompare:b.name]; }];
}

static void DNSSD_API resolved(DNSServiceRef, DNSServiceFlags, uint32_t, DNSServiceErrorType, const char *, const char *, uint16_t, uint16_t, const unsigned char *, void *);
static void DNSSD_API located(DNSServiceRef, DNSServiceFlags, uint32_t, DNSServiceErrorType, const char *, const struct sockaddr *, uint32_t, void *);

static void DNSSD_API browsed(DNSServiceRef service, DNSServiceFlags flags, uint32_t interface, DNSServiceErrorType error, const char *name,
                              const char *type, const char *domain, void *context) {
    RSFinder *me = (__bridge RSFinder *)context;
    if (me->_browse != service) return;
    if (error != kDNSServiceErr_NoError) { [me again:error]; return; }
    NSString *key = [NSString stringWithFormat:@"%s|%u", name, interface];
    [me->_seen[key] drop];
    me->_seen[key] = nil;
    if (!(flags & kDNSServiceFlagsAdd)) return;
    RSSighting *s = [RSSighting new];
    s->name = [NSString stringWithUTF8String:name] ?: @"RoomSync";
    s->finder = me;
    me->_seen[key] = s;
    if (DNSServiceResolve(&s->resolve, 0, interface, name, type, domain, resolved, (__bridge void *)s) == kDNSServiceErr_NoError)
        DNSServiceSetDispatchQueue(s->resolve, dispatch_get_main_queue());
    else s->resolve = NULL;
}

static void DNSSD_API resolved(DNSServiceRef service, DNSServiceFlags flags, uint32_t interface, DNSServiceErrorType error, const char *fullname,
                               const char *host, uint16_t port, uint16_t length, const unsigned char *text, void *context) {
    (void)flags; (void)fullname;
    RSSighting *s = (__bridge RSSighting *)context;
    if (s->resolve != service || error != kDNSServiceErr_NoError) return;
    s->port = ntohs(port);
    uint8_t size = 0;
    const void *value = TXTRecordGetValuePtr(length, text, "fp", &size);
    s->fingerprint = value ? [[[NSString alloc] initWithBytes:value length:size encoding:NSASCIIStringEncoding] lowercaseString] : nil;
    if (s->lookup) DNSServiceRefDeallocate(s->lookup);
    s->lookup = NULL;
    if (DNSServiceGetAddrInfo(&s->lookup, 0, interface, kDNSServiceProtocol_IPv4, host, located, (__bridge void *)s) == kDNSServiceErr_NoError)
        DNSServiceSetDispatchQueue(s->lookup, dispatch_get_main_queue());
    else s->lookup = NULL;
}

static void DNSSD_API located(DNSServiceRef service, DNSServiceFlags flags, uint32_t interface, DNSServiceErrorType error, const char *host,
                              const struct sockaddr *address, uint32_t ttl, void *context) {
    (void)interface; (void)host; (void)ttl;
    RSSighting *s = (__bridge RSSighting *)context;
    if (s->lookup != service || error != kDNSServiceErr_NoError || !(flags & kDNSServiceFlagsAdd) || !address || address->sa_family != AF_INET) return;
    char text[INET_ADDRSTRLEN];
    if (!inet_ntop(AF_INET, &((const struct sockaddr_in *)(const void *)address)->sin_addr, text, sizeof text)) return;
    s->address = [NSString stringWithUTF8String:text];
    RSFinder *finder = s->finder;
    if (finder.log) finder.log([NSString stringWithFormat:@"a room nearby: \"%@\" at %@:%d", s->name, s->address, s->port]);
}

- (void)browse {
    DNSServiceErrorType error = DNSServiceBrowse(&_browse, 0, kDNSServiceInterfaceIndexAny, "_roomsync._tcp", "local.", browsed, (__bridge void *)self);
    if (error) { _browse = NULL; [self again:error]; return; }
    DNSServiceSetDispatchQueue(_browse, dispatch_get_main_queue());
}

- (void)again:(DNSServiceErrorType)error {
    if (_log) _log([NSString stringWithFormat:@"looking for rooms: error %d", (int)error]);
    for (RSSighting *s in _seen.allValues) [s drop];
    [_seen removeAllObjects];
    if (_browse) DNSServiceRefDeallocate(_browse);
    _browse = NULL;
    __weak RSFinder *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [weakSelf browse]; });
}

/// Is this Mac on the hotspot of an iPhone? There the Macs get 172.20.10.2 and up, and the iPhone is always 172.20.10.1.
static BOOL onHotspot(void) {
    struct ifaddrs *list = NULL;
    BOOL yes = NO;
    if (getifaddrs(&list)) return NO;
    for (struct ifaddrs *i = list; i; i = i->ifa_next) {
        if (!i->ifa_addr || i->ifa_addr->sa_family != AF_INET || !(i->ifa_flags & IFF_UP)) continue;
        uint32_t a = ntohl(((const struct sockaddr_in *)(const void *)i->ifa_addr)->sin_addr.s_addr);
        if ((a & 0xfffffff0) == 0xac140a00 && (a & 15) > 1) yes = YES;
    }
    freeifaddrs(list);
    return yes;
}

- (void)askHotspot {
    if (_asking) return;
    if (!onHotspot()) { _hotspot = nil; return; }
    _asking = YES;
    NSString *url = [NSString stringWithFormat:@"https://172.20.10.1:%d", kPort];
    __weak RSFinder *weakSelf = self;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        // Only looks whether a RoomSync answers there; nothing is sent. The browser checks the certificate with the person.
        NSString * (^get)(NSString *) = ^(NSString *path) { return outputOf(@"/usr/bin/curl", @[ @"-sk", @"-m", @"4", @"--noproxy", @"*", [url stringByAppendingString:path] ]); };
        NSData *json = [get(@"/about") dataUsingEncoding:NSUTF8StringEncoding];
        NSDictionary *about = json ? [NSJSONSerialization JSONObjectWithData:json options:0 error:NULL] : nil;
        BOOL told = [about isKindOfClass:NSDictionary.class] && [about[@"app"] isEqual:@"roomsync"];
        BOOL there = told || (json && [get(@"/") containsString:@"<title>RoomSync"]); // older ones do not know that question
        NSString *name = told && [about[@"name"] isKindOfClass:NSString.class] && [about[@"name"] length] ? about[@"name"] : @"iPhone";
        dispatch_async(dispatch_get_main_queue(), ^{
            RSFinder *me = weakSelf;
            if (!me) return;
            me->_asking = NO;
            if (!there) { me->_hotspot = nil; return; }
            if (me->_hotspot) return;
            me->_hotspot = [RSRoom new];
            me->_hotspot.name = name;
            me->_hotspot.url = url;
            if (me->_log) me->_log(@"a room nearby: the iPhone of this hotspot");
        });
    });
}
@end

// ---------- the server ----------

@interface RSServer : NSObject
@property (nonatomic, copy) void (^onMessage)(NSDictionary *);
@property (nonatomic, copy) void (^onExit)(int code);
@property (nonatomic, readonly) BOOL alive;
- (BOOL)startIn:(NSString *)folder node:(NSString *)node error:(NSError **)error;
/// Asks it to stop, and makes it stop if that takes too long. onExit follows.
- (void)stop;
@end

@implementation RSServer {
    NSTask *_task;
    NSPipe *_input;
    NSMutableData *_rest;
}

- (BOOL)alive { return _task.running; }

- (BOOL)startIn:(NSString *)folder node:(NSString *)node error:(NSError **)error {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:node];
    task.arguments = @[ @"server.js" ];
    task.currentDirectoryURL = [NSURL fileURLWithPath:folder];
    NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
    [env removeObjectForKey:@"NODE_OPTIONS"];
    env[@"ROOMSYNC_APP"] = @"1";
    env[@"ROOMSYNC_LOOP"] = @"1"; // "Restart now" on the page works: exit code 75
    env[@"NO_OPEN"] = @"1";
    // An app that was opened from the Dock does not know where Homebrew keeps ffmpeg.
    env[@"PATH"] = [@"/opt/homebrew/bin:/usr/local/bin:" stringByAppendingString:env[@"PATH"] ?: @"/usr/bin:/bin:/usr/sbin:/sbin"];
    task.environment = env;
    NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe], *problems = [NSPipe pipe];
    task.standardInput = input;
    task.standardOutput = output;
    task.standardError = problems;
    NSMutableData *rest = [NSMutableData new];
    __weak RSServer *weakSelf = self;
    output.fileHandleForReading.readabilityHandler = ^(NSFileHandle *h) {
        NSData *data = h.availableData;
        if (!data.length) { h.readabilityHandler = nil; return; }
        dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf read:data into:rest]; });
    };
    problems.fileHandleForReading.readabilityHandler = ^(NSFileHandle *h) {
        NSData *data = h.availableData;
        if (!data.length) { h.readabilityHandler = nil; return; }
        NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"?";
        dispatch_async(dispatch_get_main_queue(), ^{ RSServer *me = weakSelf; if (me.onMessage) me.onMessage(@{@"t" : @"log", @"line" : text}); });
    };
    task.terminationHandler = ^(NSTask *ended) {
        int code = ended.terminationReason == NSTaskTerminationReasonExit ? ended.terminationStatus : 1000 + ended.terminationStatus;
        // A little later, so that its last words come first.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            RSServer *me = weakSelf;
            if (!me || me->_task != ended) return;
            me->_task = nil;
            me->_input = nil;
            if (me.onExit) me.onExit(code);
        });
    };
    if (![task launchAndReturnError:error]) return NO;
    _task = task;
    _input = input;
    _rest = rest;
    return YES;
}

- (void)read:(NSData *)data into:(NSMutableData *)rest {
    [rest appendData:data];
    for (;;) {
        NSRange end = [rest rangeOfData:[NSData dataWithBytes:"\n" length:1] options:0 range:NSMakeRange(0, rest.length)];
        if (end.location == NSNotFound) return;
        NSData *line = [rest subdataWithRange:NSMakeRange(0, end.location)];
        [rest replaceBytesInRange:NSMakeRange(0, end.location + 1) withBytes:NULL length:0];
        NSDictionary *m = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
        if (![m isKindOfClass:NSDictionary.class]) m = @{@"t" : @"log", @"line" : [[NSString alloc] initWithData:line encoding:NSUTF8StringEncoding] ?: @"?"};
        if (_onMessage) _onMessage(m);
    }
}

- (void)stop {
    NSTask *task = _task;
    if (!task) return;
    [_input.fileHandleForWriting closeAndReturnError:NULL];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (task.running) kill(task.processIdentifier, SIGKILL);
    });
}
@end

// ---------- another RoomSync that runs already ----------

/// The process of a RoomSync that start.command runs from the same folder, or 0. Nothing else is ever stopped.
static pid_t serverInTerminal(NSString *folder) {
    NSString *pids = outputOf(@"/usr/sbin/lsof", @[ @"-nP", @"-t", [NSString stringWithFormat:@"-iTCP:%d", kPort], @"-sTCP:LISTEN" ]);
    for (NSString *line in [pids componentsSeparatedByString:@"\n"]) {
        pid_t pid = line.intValue;
        if (pid <= 1) continue;
        NSString *command = outputOf(@"/bin/ps", @[ @"-o", @"command=", @"-p", line ]);
        NSString *place = outputOf(@"/usr/sbin/lsof", @[ @"-a", @"-p", line, @"-d", @"cwd", @"-Fn" ]);
        NSString *trimmed = [command stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if (![trimmed hasSuffix:@"server.js"]) continue;
        for (NSString *field in [place componentsSeparatedByString:@"\n"]) {
            if (![field hasPrefix:@"n"]) continue;
            NSString *there = [field substringFromIndex:1].stringByResolvingSymlinksInPath;
            if ([there isEqualToString:folder.stringByResolvingSymlinksInPath]) return pid;
        }
    }
    return 0;
}

// ---------- the app ----------

/// Questions are asked from the run loop and not from a block on the main queue, which would stand still meanwhile.
static void soon(void (^block)(void)) {
    [NSRunLoop.mainRunLoop performInModes:@[ NSRunLoopCommonModes ] block:block];
    CFRunLoopWakeUp(CFRunLoopGetMain());
}

@interface RSApp : NSObject <NSApplicationDelegate, NSMenuDelegate>
@end

@implementation RSApp {
    RSLog *_log;
    RSServer *_server;
    RSAnnouncer *_announcer;
    RSFinder *_finder;
    RSRoom *_joined; // this Mac is in the room of somebody else, and hosts nothing
    NSStatusItem *_item;
    id _activity;
    NSString *_folder, *_problem, *_url, *_fingerprint;
    NSDate *_opened;
    NSArray<NSString *> *_urls;
    RSState _state;
    NSInteger _others;
    BOOL _here, _updated;       // the page is open on this Mac; new files are waiting for a restart
    BOOL _quitting, _restarting, _openWhenReady;
    int _crashes;
    NSDate *_firstCrash;
}

- (void)applicationDidFinishLaunching:(NSNotification *)note {
    (void)note;
    _log = [RSLog new];
    _state = RSStarting;
    [NSUserDefaults.standardUserDefaults registerDefaults:@{kWindow : @NO, kPageOpen : @NO}];
    NSAppleEventDescriptor *event = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
    BOOL atLogin = event.eventID == kAEOpenApplication && [event paramDescriptorForKeyword:keyAEPropData].enumCodeValue == keyAELaunchedAsLogInItem;
    _openWhenReady = !atLogin;
    // The music must go on when the screen is off, and the server must not be slowed down.
    _activity = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiated | NSActivityLatencyCritical reason:@"RoomSync plays music for the room"];

    __weak RSApp *weakSelf = self;
    _announcer = [RSAnnouncer new];
    _announcer.log = ^(NSString *line) { RSApp *me = weakSelf; if (me) [me->_log line:line]; };
    _finder = [RSFinder new];
    _finder.log = _announcer.log;
    _opened = NSDate.date;
    [_finder start];
    _server = [RSServer new];
    _server.onMessage = ^(NSDictionary *m) { [weakSelf heard:m]; };
    _server.onExit = ^(int code) { [weakSelf ended:code]; };

    [self makeMenus];
    [_log line:[NSString stringWithFormat:@"--- RoomSync app %@, macOS %@%@", NSBundle.mainBundle.infoDictionary[@"CFBundleVersion"],
                                          NSProcessInfo.processInfo.operatingSystemVersionString, atLogin ? @", opened at login" : @""]];
    [self findFolder];
}

// ----- the folder -----

- (void)findFolder {
    NSString *chosen = [NSUserDefaults.standardUserDefaults stringForKey:kFolder];
    NSString *built = NSBundle.mainBundle.infoDictionary[@"RSFolder"];
    [self show:RSStarting problem:nil];
    // Reading may wait for macOS's question about the Desktop folder, so not on the main queue.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSString *found = nil, *closed = nil;
        for (NSString *folder in @[ chosen ?: @"", built ?: @"" ]) {
            if (!folder.length) continue;
            NSString *file = [folder stringByAppendingPathComponent:@"server.js"];
            NSError *error = nil;
            if ([NSData dataWithContentsOfFile:file options:0 error:&error]) { found = folder; break; }
            if (error.code == NSFileReadNoPermissionError) closed = folder;
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            if (found) { self->_folder = found; [self launch]; }
            else soon(^{ [self noFolder:closed]; });
        });
    });
}

- (void)noFolder:(NSString *)closed {
    NSAlert *alert = [NSAlert new];
    if (closed) {
        [_log line:@"may not read the folder"];
        [self show:RSStopped problem:@"RoomSync may not open its folder"];
        alert.messageText = @"RoomSync may not open its own folder";
        alert.informativeText = [NSString stringWithFormat:@"RoomSync is in “%@”. In System Settings, open Privacy & Security, then Files & Folders, and allow RoomSync there. Then try again.",
                                                           closed.stringByAbbreviatingWithTildeInPath];
        [alert addButtonWithTitle:@"Try Again"];
        [alert addButtonWithTitle:@"Open System Settings"];
    } else {
        [_log line:@"the folder is gone"];
        [self show:RSStopped problem:@"The RoomSync folder was not found"];
        alert.messageText = @"Where is the RoomSync folder?";
        alert.informativeText = @"It was moved or renamed. Choose the folder that has “start.command” and “server.js” in it.";
        [alert addButtonWithTitle:@"Choose Folder…"];
    }
    [alert addButtonWithTitle:@"Quit"];
    [NSApp activateIgnoringOtherApps:YES];
    NSModalResponse answer = [alert runModal];
    if (closed) {
        if (answer == NSAlertFirstButtonReturn) { [self findFolder]; return; }
        if (answer == NSAlertSecondButtonReturn) {
            [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders"]];
            return; // "Start" in the menu tries again
        }
    } else if (answer == NSAlertFirstButtonReturn) { [self chooseFolder]; return; }
    [NSApp terminate:nil];
}

- (void)chooseFolder {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.message = @"Choose the RoomSync folder.";
    panel.prompt = @"Choose";
    if ([panel runModal] == NSModalResponseOK && panel.URL.path) {
        if ([NSFileManager.defaultManager fileExistsAtPath:[panel.URL.path stringByAppendingPathComponent:@"server.js"]])
            [NSUserDefaults.standardUserDefaults setObject:panel.URL.path forKey:kFolder];
        [self findFolder];
        return;
    }
    [self noFolder:nil];
}

// ----- starting and stopping -----

- (NSString *)node {
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *own = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"Contents/Helpers/node"];
    for (NSString *path in @[ own, NSBundle.mainBundle.infoDictionary[@"RSNode"] ?: @"", @"/opt/homebrew/bin/node", @"/usr/local/bin/node" ])
        if (path.length && [files isExecutableFileAtPath:path]) return path;
    return nil;
}

- (void)launch {
    if (_server.alive) return;
    NSString *data = [_folder stringByAppendingPathComponent:@"data"];
    [NSFileManager.defaultManager createDirectoryAtPath:data withIntermediateDirectories:YES attributes:nil error:NULL];
    _log.file = [data stringByAppendingPathComponent:@"mac-app.log"];
    [self show:RSStarting problem:nil];
    NSString *node = [self node];
    NSError *error = nil;
    if (!node) { [self trouble:@"A part of RoomSync is missing" text:@"Double-click “Install on Mac.command” in the “mac” folder again." again:NO]; return; }
    [_log line:[NSString stringWithFormat:@"starting with %@", node]];
    if (![_server startIn:_folder node:node error:&error]) {
        [_log line:[NSString stringWithFormat:@"could not start: %@", error]];
        [self trouble:@"RoomSync could not start" text:error.localizedDescription again:YES];
    }
}

- (void)heard:(NSDictionary *)m {
    NSString *t = [m[@"t"] isKindOfClass:NSString.class] ? m[@"t"] : @"";
    if ([t isEqualToString:@"log"]) {
        [_log line:[[m[@"line"] description] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]];
    } else if ([t isEqualToString:@"running"]) {
        BOOL first = _state != RSRunning;
        _url = [m[@"url"] description];
        _urls = [m[@"urls"] isKindOfClass:NSArray.class] ? m[@"urls"] : @[];
        [_log line:[NSString stringWithFormat:@"running at %@", [_urls componentsJoinedByString:@" "]]];
        _fingerprint = [m[@"fp"] description];
        [_announcer announcePort:(uint16_t)[m[@"port"] intValue] fingerprint:_fingerprint];
        [self show:RSRunning problem:nil];
        if (first && _openWhenReady) [self lookAround];
        _openWhenReady = NO;
    } else if ([t isEqualToString:@"room"]) {
        _others = [m[@"n"] integerValue];
        _here = [m[@"here"] boolValue];
        _updated = [m[@"updated"] boolValue];
        [self refresh];
    } else if ([t isEqualToString:@"error"]) {
        [_log line:[NSString stringWithFormat:@"error %@: %@", m[@"code"], m[@"message"]]];
        _problem = [m[@"code"] isEqual:@"EADDRINUSE"] ? @"port" : [m[@"message"] description];
    }
}

- (void)ended:(int)code {
    [_log line:[NSString stringWithFormat:@"the server ended with code %d", code]];
    [_announcer stop];
    NSString *problem = _problem;
    _problem = nil;
    _others = 0;
    _here = _updated = NO;
    if (_quitting) { [NSApp replyToApplicationShouldTerminate:YES]; return; }
    if (_joined) { [self show:RSStopped problem:nil]; return; }
    if (code == 75 || _restarting) { _restarting = NO; [self launch]; return; } // the pages that are open come back by themselves
    if ([problem isEqualToString:@"port"]) { [self portTaken]; return; }
    if (!problem && _state == RSRunning) { // it broke down while it was running
        if (!_firstCrash || -_firstCrash.timeIntervalSinceNow > 120) { _firstCrash = NSDate.date; _crashes = 0; }
        if (++_crashes <= 3) {
            [self show:RSStarting problem:nil];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self launch]; });
            return;
        }
    }
    [self trouble:@"RoomSync stopped" text:problem ?: @"The reason is in the log." again:YES];
}

- (void)trouble:(NSString *)title text:(NSString *)text again:(BOOL)again {
    [self show:RSStopped problem:title];
    soon(^{ [self ask:title text:text again:again]; });
}

- (void)ask:(NSString *)title text:(NSString *)text again:(BOOL)again {
    NSAlert *alert = [NSAlert new];
    alert.messageText = title;
    alert.informativeText = text;
    [alert addButtonWithTitle:again ? @"Try Again" : @"OK"];
    if (again && _log.file) [alert addButtonWithTitle:@"Show Log"];
    if (again) [alert addButtonWithTitle:@"Quit"];
    [NSApp activateIgnoringOtherApps:YES];
    NSModalResponse answer = [alert runModal];
    if (!again) return;
    if (answer == NSAlertFirstButtonReturn) { _crashes = 0; [self findFolder]; }
    else if (answer == NSAlertSecondButtonReturn && _log.file) [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:_log.file]];
    else [NSApp terminate:nil];
}

/// Something else has the port. Usually that is RoomSync itself, in a Terminal window.
- (void)portTaken {
    [self show:RSStopped problem:@"RoomSync already runs somewhere else"];
    NSString *folder = _folder;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        pid_t pid = serverInTerminal(folder);
        soon(^{ [self takeOver:pid]; });
    });
}

- (void)takeOver:(pid_t)pid {
    NSAlert *alert = [NSAlert new];
    alert.messageText = pid ? @"RoomSync already runs in a Terminal window" : @"Another program is in the way";
    alert.informativeText = pid ? @"This app can take over. The music stops for a moment, and all devices come back by themselves."
                                : [NSString stringWithFormat:@"It uses port %d, which RoomSync needs. If RoomSync runs in a Terminal window, close that window first.", kPort];
    [alert addButtonWithTitle:pid ? @"Take Over" : @"Try Again"];
    [alert addButtonWithTitle:@"Quit"];
    [NSApp activateIgnoringOtherApps:YES];
    if ([alert runModal] != NSAlertFirstButtonReturn) { [NSApp terminate:nil]; return; }
    if (!pid) { [self launch]; return; }
    [self show:RSStarting problem:nil];
    [_log line:[NSString stringWithFormat:@"taking over from process %d", pid]];
    NSString *folder = _folder;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if (serverInTerminal(folder) == pid) kill(pid, SIGTERM); // looked at again: the question may have been open for long
        for (int i = 0; i < 50 && kill(pid, 0) == 0; i++) usleep(100000);
        dispatch_async(dispatch_get_main_queue(), ^{ [self launch]; });
    });
}

- (void)restart:(id)sender {
    (void)sender;
    _crashes = 0;
    if (_joined) { _joined = nil; _openWhenReady = YES; _opened = nil; }
    if (!_server.alive) { [self findFolder]; return; }
    _restarting = YES;
    [self show:RSStarting problem:nil];
    [_server stop];
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
    (void)app;
    if (_quitting) return NSTerminateLater;
    [NSUserDefaults.standardUserDefaults setBool:_here forKey:kPageOpen];
    if (!_server.alive) return NSTerminateNow;
    // Not when the Mac shuts down or somebody logs out: a question would hold that up.
    BOOL byPerson = [NSAppleEventManager.sharedAppleEventManager.currentAppleEvent attributeDescriptorForKeyword:kAEQuitReason] == nil;
    if (byPerson && _others > 0) {
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"Stop the music for everybody?";
        alert.informativeText = _others == 1 ? @"One other device is in the room." : [NSString stringWithFormat:@"%ld other devices are in the room.", (long)_others];
        [alert addButtonWithTitle:@"Quit RoomSync"];
        [alert addButtonWithTitle:@"Cancel"];
        [NSApp activateIgnoringOtherApps:YES];
        if ([alert runModal] != NSAlertFirstButtonReturn) return NSTerminateCancel;
        if (!_server.alive) return NSTerminateNow;
    }
    _quitting = YES;
    [_server stop];
    return NSTerminateLater;
}

// ----- rooms of others -----

/// Those of others, without our own.
- (NSArray<RSRoom *> *)nearby {
    NSMutableArray *list = [NSMutableArray new];
    for (RSRoom *room in _finder.rooms) if (!room.fingerprint || ![room.fingerprint isEqualToString:_fingerprint]) [list addObject:room];
    return list;
}

/// Just opened: is there a room already? Announcements take a moment to come in.
- (void)lookAround {
    NSTimeInterval left = _opened ? 1.8 + _opened.timeIntervalSinceNow : 0; // nil: somebody chose to host here
    BOOL ask = _opened != nil;
    _opened = nil;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(MAX(0, left) * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        RSRoom *room = ask && self->_state == RSRunning && self->_others == 0 ? self.nearby.firstObject : nil;
        if (room) soon(^{ [self offer:room]; });
        else [self openWhenNeeded];
    });
}

- (void)offer:(RSRoom *)room {
    NSAlert *alert = [NSAlert new];
    alert.messageText = [NSString stringWithFormat:@"“%@” already has a room here", room.name];
    alert.informativeText = @"Join it to play along with the others, or start a room of your own on this Mac.";
    [alert addButtonWithTitle:[NSString stringWithFormat:@"Join “%@”", room.name]];
    [alert addButtonWithTitle:@"Host on This Mac"];
    [NSApp activateIgnoringOtherApps:YES];
    if ([alert runModal] == NSAlertFirstButtonReturn) [self join:room];
    else [self openWhenNeeded];
}

- (void)joinFromMenu:(NSMenuItem *)item {
    RSRoom *room = item.representedObject;
    if (_server.alive && _others > 0) {
        NSAlert *alert = [NSAlert new];
        alert.messageText = [NSString stringWithFormat:@"Leave your own room and join “%@”?", room.name];
        alert.informativeText = _others == 1 ? @"One other device is in your room. The music stops there." : [NSString stringWithFormat:@"%ld other devices are in your room. The music stops there.", (long)_others];
        [alert addButtonWithTitle:@"Join"];
        [alert addButtonWithTitle:@"Cancel"];
        [NSApp activateIgnoringOtherApps:YES];
        if ([alert runModal] != NSAlertFirstButtonReturn) return;
    }
    [self join:room];
}

/// This Mac stops hosting: two rooms on one Mac would play over each other.
- (void)join:(RSRoom *)room {
    [_log line:[NSString stringWithFormat:@"joining \"%@\" at %@", room.name, room.url]];
    _joined = room;
    _openWhenReady = NO;
    if (_server.alive) [_server stop];
    [self show:RSStopped problem:nil];
    [self browse:room.url];
}

// ----- the page -----

- (void)openWhenNeeded {
    if (![NSUserDefaults.standardUserDefaults boolForKey:kPageOpen]) { [self openPage:nil]; return; }
    // A page from last time finds the room again within seconds; a second one would push it out.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (!self->_here && self->_state == RSRunning) [self openPage:nil];
    });
}

- (void)openPage:(id)sender {
    (void)sender;
    if (_joined) {
        for (RSRoom *room in self.nearby) if (_joined.fingerprint && [room.fingerprint isEqualToString:_joined.fingerprint]) _joined = room; // it may have moved
        [self browse:_joined.url];
        return;
    }
    if (_state != RSRunning || !_url) { if (_state == RSStopped) [self restart:nil]; else _openWhenReady = YES; return; }
    NSWorkspace *space = NSWorkspace.sharedWorkspace;
    NSURL *page = [NSURL URLWithString:_url], *chrome = [space URLForApplicationWithBundleIdentifier:kChrome];
    BOOL tab = ![NSUserDefaults.standardUserDefaults boolForKey:kWindow] || !chrome;
    if (_here) { // it is open already: bring its browser to the front
        NSURL *browser = tab ? [space URLForApplicationToOpenURL:page] : chrome;
        if (browser) { [space openApplicationAtURL:browser configuration:[NSWorkspaceOpenConfiguration configuration] completionHandler:nil]; return; }
    }
    [self browse:_url];
}

- (void)browse:(NSString *)url {
    NSWorkspace *space = NSWorkspace.sharedWorkspace;
    NSURL *page = [NSURL URLWithString:url], *chrome = [space URLForApplicationWithBundleIdentifier:kChrome];
    if (![NSUserDefaults.standardUserDefaults boolForKey:kWindow] || !chrome) { [space openURL:page]; return; }
    // Chrome shows a page as a window of its own, without tabs and address bar.
    NSWorkspaceOpenConfiguration *how = [NSWorkspaceOpenConfiguration configuration];
    how.arguments = @[ [@"--app=" stringByAppendingString:url], @"--window-size=1440,900" ];
    how.createsNewApplicationInstance = YES; // hands the page over to the Chrome that runs, and ends
    [space openApplicationAtURL:chrome configuration:how completionHandler:^(NSRunningApplication *app, NSError *error) {
        if (!app && error) dispatch_async(dispatch_get_main_queue(), ^{ [NSWorkspace.sharedWorkspace openURL:page]; });
    }];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
    (void)app; (void)visible;
    [self openPage:nil];
    return NO;
}

- (void)copyAddress:(id)sender {
    (void)sender;
    if (!_urls.count) return;
    [NSPasteboard.generalPasteboard clearContents];
    [NSPasteboard.generalPasteboard setString:_urls[0] forType:NSPasteboardTypeString];
}

- (void)toggleWindow:(id)sender {
    (void)sender;
    NSUserDefaults *d = NSUserDefaults.standardUserDefaults;
    [d setBool:![d boolForKey:kWindow] forKey:kWindow];
}

- (void)showFolder:(id)sender {
    (void)sender;
    if (_folder) [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:_folder]];
}

- (void)toggleLogin:(id)sender {
    (void)sender;
    SMAppService *me = SMAppService.mainAppService;
    NSError *error = nil;
    BOOL ok = me.status == SMAppServiceStatusEnabled ? [me unregisterAndReturnError:&error] : [me registerAndReturnError:&error];
    [_log line:[NSString stringWithFormat:@"open at login: %@ %@", ok ? @"changed" : @"not changed", error ?: @""]];
    if (!ok || me.status == SMAppServiceStatusRequiresApproval) [SMAppService openSystemSettingsLoginItems];
}

// ----- menus -----

- (void)makeMenus {
    NSMenu *bar = [NSMenu new];
    NSMenuItem *first = [bar addItemWithTitle:@"" action:nil keyEquivalent:@""], *room = [bar addItemWithTitle:@"" action:nil keyEquivalent:@""];
    NSMenu *app = first.submenu = [NSMenu new];
    [app addItemWithTitle:@"About RoomSync" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"Hide RoomSync" action:@selector(hide:) keyEquivalent:@"h"];
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"Quit RoomSync" action:@selector(terminate:) keyEquivalent:@"q"];
    NSMenu *menu = room.submenu = [[NSMenu alloc] initWithTitle:@"Room"];
    menu.delegate = self;
    NSApp.mainMenu = bar;

    _item = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
    _item.button.image = [self mark];
    _item.menu = [NSMenu new];
    _item.menu.delegate = self;
    [self refresh];
}

/// The dot and the three waves of RoomSync, in the colour of the menu bar.
- (NSImage *)mark {
    NSImage *image = [NSImage imageWithSize:NSMakeSize(18, 18) flipped:NO drawingHandler:^BOOL(NSRect r) {
        (void)r;
        NSPoint c = NSMakePoint(3.6, 9);
        [NSColor.blackColor set];
        [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(c.x - 1.9, c.y - 1.9, 3.8, 3.8)] fill];
        for (int i = 0; i < 3; i++) {
            NSBezierPath *wave = [NSBezierPath bezierPath];
            [wave appendBezierPathWithArcWithCenter:c radius:5 + 3.7 * i startAngle:-42 endAngle:42];
            wave.lineWidth = 1.7;
            wave.lineCapStyle = NSLineCapStyleRound;
            [wave stroke];
        }
        return YES;
    }];
    image.template = YES;
    image.accessibilityDescription = @"RoomSync";
    return image;
}

- (void)menuNeedsUpdate:(NSMenu *)menu { [self fill:menu quit:menu == _item.menu]; }

- (NSMenu *)applicationDockMenu:(NSApplication *)app {
    (void)app;
    NSMenu *menu = [NSMenu new];
    [self fill:menu quit:NO];
    return menu;
}

- (void)fill:(NSMenu *)menu quit:(BOOL)quit {
    [menu removeAllItems];
    menu.autoenablesItems = NO;
    NSMenuItem * (^add)(NSString *, SEL, BOOL) = ^(NSString *title, SEL action, BOOL enabled) {
        NSMenuItem *item = [menu addItemWithTitle:title action:action keyEquivalent:@""];
        item.target = self;
        item.enabled = enabled;
        return item;
    };
    BOOL runs = _state == RSRunning;
    add([self status], nil, NO);
    [menu addItem:NSMenuItem.separatorItem];
    add(_joined ? [NSString stringWithFormat:@"Open the Room of “%@”", _joined.name] : @"Open RoomSync", @selector(openPage:), runs || _joined);
    if (_urls.count && !_joined) add([@"Copy Address for Other Devices  " stringByAppendingString:_urls[0]], @selector(copyAddress:), runs);
    [menu addItem:NSMenuItem.separatorItem];
    for (RSRoom *room in self.nearby) {
        if ([room.url isEqualToString:_joined.url] || (_joined.fingerprint && [room.fingerprint isEqualToString:_joined.fingerprint])) continue;
        add([NSString stringWithFormat:@"Join the Room of “%@”", room.name], @selector(joinFromMenu:), YES).representedObject = room;
    }
    add(_joined ? @"Host on This Mac Instead" : _state == RSStopped ? @"Start" : _updated ? @"Restart to Use the New Version" : @"Restart", @selector(restart:), _state != RSStarting);
    add(@"Show RoomSync Folder", @selector(showFolder:), _folder != nil);
    [menu addItem:NSMenuItem.separatorItem];
    add(@"Open at Login", @selector(toggleLogin:), YES).state = SMAppService.mainAppService.status == SMAppServiceStatusEnabled ? NSControlStateValueOn : NSControlStateValueOff;
    if ([NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:kChrome])
        add(@"Open in Its Own Chrome Window", @selector(toggleWindow:), YES).state = [NSUserDefaults.standardUserDefaults boolForKey:kWindow] ? NSControlStateValueOn : NSControlStateValueOff;
    if (!quit) return;
    [menu addItem:NSMenuItem.separatorItem];
    NSMenuItem *end = [menu addItemWithTitle:@"Quit RoomSync" action:@selector(terminate:) keyEquivalent:@"q"];
    end.target = NSApp;
}

- (NSString *)status {
    if (_joined) return [NSString stringWithFormat:@"In the room of “%@”", _joined.name];
    if (_state == RSStarting) return @"Starting…";
    if (_state == RSStopped) return _problem ?: @"Not running";
    return _others == 0 ? @"Running, no other devices yet" : _others == 1 ? @"Running, 1 other device" : [NSString stringWithFormat:@"Running, %ld other devices", (long)_others];
}

- (void)show:(RSState)state problem:(NSString *)problem {
    _state = state;
    _problem = [problem copy];
    [self refresh];
}

- (void)refresh {
    _item.button.toolTip = [@"RoomSync: " stringByAppendingString:[self status]];
    _item.button.appearsDisabled = _state != RSRunning && !_joined;
    NSApp.dockTile.badgeLabel = _updated ? @"New" : nil;
}
@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        static RSApp *delegate; // NSApplication does not keep it
        delegate = [RSApp new];
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app run];
    }
    return 0;
}
