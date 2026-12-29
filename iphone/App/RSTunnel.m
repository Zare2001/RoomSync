#import "RSTunnel.h"
#import "RSLog.h"
#import <CommonCrypto/CommonDigest.h>
#import <Security/Security.h>
#import <dns_sd.h>

// Rules of this file
// - Everything runs on one serial queue per tunnel. The public methods only hop onto it; results hop to the main queue.
// - State handlers hold their owner weakly: the owner holds the connection, and the connection holds the handler.
// - Receive and send completions hold the pipe strongly: Network.framework calls each exactly once, also after a cancel.

const uint16_t RSTunnelFirstPort = 47811;
static const int kPorts = 10;
static const uint32_t kChunk = 64 * 1024;
static const NSTimeInterval kDialSeconds = 6;

static void after(dispatch_queue_t queue, NSTimeInterval seconds, dispatch_block_t block) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)), queue, block);
}
static NSTimeInterval uptime(void) { return (NSTimeInterval)clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / NSEC_PER_SEC; }

static NSString *hashOf(SecCertificateRef certificate) {
    CFDataRef der = certificate ? SecCertificateCopyData(certificate) : NULL;
    if (!der) return nil;
    unsigned char hash[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(CFDataGetBytePtr(der), (CC_LONG)CFDataGetLength(der), hash);
    CFRelease(der);
    NSMutableString *hex = [NSMutableString stringWithCapacity:2 * CC_SHA256_DIGEST_LENGTH];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) [hex appendFormat:@"%02x", hash[i]];
    return [hex copy];
}

/// Of the certificate the host has just proved to own the key of: the first of the chain.
static NSString *fingerprintOf(sec_protocol_metadata_t metadata, sec_trust_t trustRef) {
    NSString *result = nil;
    SecTrustRef trust = sec_trust_copy_ref(trustRef);
    if (trust) {
        CFArrayRef chain = SecTrustCopyCertificateChain(trust);
        if (chain && CFArrayGetCount(chain) > 0) result = hashOf((SecCertificateRef)CFArrayGetValueAtIndex(chain, 0));
        if (chain) CFRelease(chain);
        CFRelease(trust);
    }
    if (result) return result;
    __block NSString *first = nil;
    __block BOOL seen = NO;
    sec_protocol_metadata_access_peer_certificate_chain(metadata, ^(sec_certificate_t item) {
        if (seen) return;
        seen = YES;
        SecCertificateRef certificate = sec_certificate_copy_ref(item);
        first = hashOf(certificate);
        if (certificate) CFRelease(certificate);
    });
    return first;
}

static RSProblem problemOf(nw_connection_t connection, nw_error_t error) {
    nw_path_t path = nw_connection_copy_current_path(connection);
    if (path && nw_path_get_status(path) == nw_path_status_unsatisfied
        && nw_path_get_unsatisfied_reason(path) == nw_path_unsatisfied_reason_local_network_denied) return RSProblemLocalNetwork;
    if (!error) return RSProblemUnreachable;
    int code = nw_error_get_error_code(error);
    switch (nw_error_get_error_domain(error)) {
        case nw_error_domain_posix:
            if (code == ECONNREFUSED) return RSProblemRefused;
            return code == ETIMEDOUT ? RSProblemTimeout : RSProblemUnreachable;
        case nw_error_domain_dns: return code == kDNSServiceErr_PolicyDenied ? RSProblemLocalNetwork : RSProblemUnreachable;
        case nw_error_domain_tls: return RSProblemNotSecure;
        default: return RSProblemUnreachable;
    }
}

#pragma mark - Dialer

/// One TLS connection to the host. Tries the given endpoints in turn.
@interface RSDialer : NSObject
/// The host's certificate, once it was seen.
@property (nonatomic, readonly, copy, nullable) NSString *presented;
@property (nonatomic, readonly) RSProblem problem;
/// The address that worked.
@property (nonatomic, readonly, nullable) nw_endpoint_t resolved;
/// After `done(connection)`: the connection failed or is closed for good.
@property (nonatomic, copy, nullable) void (^onLost)(void);
@end

@implementation RSDialer {
    dispatch_queue_t _queue;
    NSMutableArray<nw_endpoint_t> *_left;
    NSString *_expected; // nil = take any and report it
    nw_connection_t _connection;
    void (^_done)(nw_connection_t _Nullable);
    int _try;
}

- (instancetype)initWithQueue:(dispatch_queue_t)queue endpoints:(NSArray<nw_endpoint_t> *)endpoints expected:(NSString *)expected
                         done:(void (^)(nw_connection_t _Nullable))done {
    if ((self = [super init])) {
        _queue = queue;
        _left = [endpoints mutableCopy];
        _expected = [expected copy];
        _done = [done copy];
    }
    return self;
}

- (nw_parameters_t)parametersForTry:(int)try {
    __weak RSDialer *weakSelf = self;
    dispatch_queue_t queue = _queue;
    NSString *expected = _expected;
    nw_parameters_t p = nw_parameters_create_secure_tcp(^(nw_protocol_options_t tls) {
        sec_protocol_options_t sec = nw_tls_copy_sec_protocol_options(tls);
        // A resumed session shows no certificate. The handshake is cheap here; the check must always happen.
        sec_protocol_options_set_tls_resumption_enabled(sec, false);
        sec_protocol_options_set_tls_tickets_enabled(sec, false);
        sec_protocol_options_set_verify_block(sec, ^(sec_protocol_metadata_t metadata, sec_trust_t trust, sec_protocol_verify_complete_t complete) {
            NSString *seen = fingerprintOf(metadata, trust);
            BOOL good = seen != nil && (expected == nil || [seen isEqualToString:expected]);
            RSDialer *me = weakSelf;
            if (me && me->_try == try) {
                me->_presented = seen;
                if (!good) me->_problem = RSProblemIdentity;
            }
            complete(good);
            if (!good) dispatch_async(queue, ^{
                RSDialer *later = weakSelf;
                if (later && later->_done && later->_try == try) [later giveUp];
            });
        }, queue);
    }, ^(nw_protocol_options_t tcp) {
        nw_tcp_options_set_no_delay(tcp, true);
        // Notices a MacBook that went to sleep or left, after about 20 s.
        nw_tcp_options_set_enable_keepalive(tcp, true);
        nw_tcp_options_set_keepalive_idle_time(tcp, 10);
        nw_tcp_options_set_keepalive_interval(tcp, 4);
        nw_tcp_options_set_keepalive_count(tcp, 3);
    });
    nw_parameters_prohibit_interface_type(p, nw_interface_type_cellular); // the host is in this room
    nw_parameters_set_prefer_no_proxy(p, true);
    return p;
}

- (void)start {
    if (!_done) return;
    nw_endpoint_t endpoint = _left.firstObject;
    if (!endpoint) { [self finish:nil]; return; }
    [_left removeObjectAtIndex:0];
    int try = ++_try;
    _problem = RSProblemTimeout;
    _presented = nil;
    nw_connection_t c = nw_connection_create(endpoint, [self parametersForTry:try]);
    if (!c) { _problem = RSProblemUnreachable; [self start]; return; }
    _connection = c;
    nw_connection_set_queue(c, _queue);
    __weak RSDialer *weakSelf = self;
    nw_connection_set_state_changed_handler(c, ^(nw_connection_state_t state, nw_error_t error) {
        [weakSelf state:state error:error try:try];
    });
    nw_connection_start(c);
    after(_queue, _left.count ? kDialSeconds / 2 : kDialSeconds, ^{
        RSDialer *me = weakSelf;
        if (me && me->_done && me->_try == try) [me giveUp];
    });
}

- (void)state:(nw_connection_state_t)state error:(nw_error_t)error try:(int)try {
    if (try != _try) return;
    if (!_done) { // already handed over
        if (state == nw_connection_state_failed || state == nw_connection_state_cancelled) {
            void (^lost)(void) = _onLost;
            _onLost = nil;
            if (lost) lost();
        }
        return;
    }
    switch (state) {
        case nw_connection_state_ready: {
            nw_path_t path = nw_connection_copy_current_path(_connection);
            nw_endpoint_t remote = path ? nw_path_copy_effective_remote_endpoint(path) : nil;
            if (remote && nw_endpoint_get_type(remote) == nw_endpoint_type_address) _resolved = remote;
            _problem = RSProblemNone;
            [self finish:_connection];
            break;
        }
        case nw_connection_state_waiting:
        case nw_connection_state_failed: {
            if (_problem != RSProblemIdentity) _problem = problemOf(_connection, error);
            // "Waiting" can still turn out well, when the Wi-Fi comes back or the person allows it. A clear no cannot.
            if (state == nw_connection_state_failed || _problem == RSProblemIdentity || _problem == RSProblemRefused
                || _problem == RSProblemNotSecure) [self giveUp];
            break;
        }
        case nw_connection_state_cancelled: [self giveUp]; break;
        default: break;
    }
}

- (void)giveUp {
    ++_try; // the old connection has nothing more to say
    if (_connection) nw_connection_force_cancel(_connection);
    _connection = nil;
    [self start];
}

- (void)finish:(nw_connection_t)connection {
    void (^done)(nw_connection_t) = _done;
    _done = nil;
    if (done) done(connection);
}

/// No blocks are called after this.
- (void)cancel {
    _done = nil;
    _onLost = nil;
    ++_try;
    if (_connection) nw_connection_force_cancel(_connection);
    _connection = nil;
}
@end

#pragma mark - Pipe

/// One connection of the web view, joined to one connection to the host.
@interface RSPipe : NSObject
@end

@implementation RSPipe {
    dispatch_queue_t _queue;
    nw_connection_t _local, _remote;
    RSDialer *_dialer;
    void (^_gone)(void);
    BOOL _ending, _localClosed;
    int _directionsDone;
    NSTimeInterval _lastMoved;
}

/// `gone`: everything is closed, once.
- (instancetype)initWithLocal:(nw_connection_t)local queue:(dispatch_queue_t)queue gone:(void (^)(void))gone {
    if ((self = [super init])) {
        _local = local;
        _queue = queue;
        _gone = [gone copy];
    }
    return self;
}

- (void)startWithDialer:(RSDialer *)dialer {
    _dialer = dialer;
    __weak RSPipe *weakSelf = self;
    nw_connection_set_queue(_local, _queue);
    nw_connection_set_state_changed_handler(_local, ^(nw_connection_state_t state, nw_error_t error) {
        (void)error;
        RSPipe *me = weakSelf;
        if (!me) return;
        if (state == nw_connection_state_failed) [me end:YES];
        else if (state == nw_connection_state_cancelled) { me->_localClosed = YES; [me end:YES]; [me checkGone]; }
    });
    nw_connection_start(_local);
    [dialer start];
}

/// Nothing was read from the web view before this, so nothing can get lost while the host is being dialled.
- (void)connected:(nw_connection_t)remote {
    if (_ending || !remote) { [self end:YES]; return; }
    _remote = remote;
    __weak RSPipe *weakSelf = self;
    // The pumps notice this themselves and first pass on what had arrived. This is only for a pump that stands still.
    dispatch_queue_t queue = _queue;
    _dialer.onLost = ^{ after(queue, 1, ^{ [weakSelf end:NO]; }); };
    [self pumpFrom:_local to:_remote];
    [self pumpFrom:_remote to:_local];
}

/// One chunk at a time in each direction: the next is read only after the last was taken. A slow reader slows the sender.
- (void)pumpFrom:(nw_connection_t)from to:(nw_connection_t)to {
    nw_connection_receive(from, 1, kChunk, ^(dispatch_data_t data, nw_content_context_t context, bool complete, nw_error_t error) {
        if (self->_ending) return;
        BOOL some = data && dispatch_data_get_size(data) > 0;
        BOOL closed = complete && (!some || !context || nw_content_context_get_is_final(context));
        dispatch_block_t next = ^{
            if (self->_ending) return;
            if (closed) [self closeWriting:to];
            else if (error) [self end:NO];
            else [self pumpFrom:from to:to];
        };
        if (!some) { next(); return; }
        self->_lastMoved = uptime();
        nw_connection_send(to, data, NW_CONNECTION_DEFAULT_STREAM_CONTEXT, false, ^(nw_error_t sendError) {
            if (sendError) [self end:to == self->_local]; else next();
        });
    });
}

/// One side has said all it had to say. The other direction goes on until it is done as well.
- (void)closeWriting:(nw_connection_t)to {
    nw_connection_send(to, NULL, NW_CONNECTION_DEFAULT_STREAM_CONTEXT, true, ^(nw_error_t error) {
        if (self->_ending) return;
        if (error || ++self->_directionsDone == 2) { [self end:NO]; return; }
        self->_lastMoved = uptime();
        [self watchHalfClosed];
    });
}

/// A half-closed connection on which nothing moves any more would stay for ever if the other side has disappeared.
- (void)watchHalfClosed {
    __weak RSPipe *weakSelf = self;
    after(_queue, 15, ^{
        RSPipe *me = weakSelf;
        if (!me || me->_ending) return;
        if (uptime() - me->_lastMoved > 40) [me end:NO]; else [me watchHalfClosed];
    });
}

/// `atOnce`: do not wait for anything still on its way.
- (void)end:(BOOL)atOnce {
    if (_ending) return;
    _ending = YES;
    if (atOnce) nw_connection_force_cancel(_local); else nw_connection_cancel(_local);
    if (_remote && !atOnce) { _dialer.onLost = nil; nw_connection_cancel(_remote); } else [_dialer cancel];
    _dialer = nil;
    _remote = nil;
    // In case the last word about the local connection never comes.
    __weak RSPipe *weakSelf = self;
    after(_queue, 5, ^{
        RSPipe *me = weakSelf;
        if (me) { me->_localClosed = YES; [me checkGone]; }
    });
}

- (void)checkGone {
    if (!_ending || !_localClosed) return;
    void (^gone)(void) = _gone;
    _gone = nil;
    if (gone) gone();
}
@end

#pragma mark - Tunnel

@implementation RSTunnel {
    dispatch_queue_t _queue;
    nw_endpoint_t _endpoint;
    nw_endpoint_t _resolved; // where the host was last time: saves asking for its name again
    NSString *_fingerprint, *_reported;
    NSMutableSet<RSPipe *> *_pipes;

    RSDialer *_probe;
    int _probeRun;

    nw_listener_t _listener;  // the one in use, or being opened
    int _listenerRun;         // handlers of older listeners are ignored
    int _closing;             // listeners that are not closed completely yet
    BOOL _ready, _closed;
    uint16_t _port;           // of the page; 0 = none yet
    int _openRun, _accepted;
    void (^_openDone)(uint16_t);
}

- (instancetype)initWithEndpoint:(nw_endpoint_t)endpoint fingerprint:(NSString *)fingerprint {
    if ((self = [super init])) {
        _queue = dispatch_queue_create("roomsync.tunnel", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
        _endpoint = endpoint;
        _fingerprint = [fingerprint copy];
        _pipes = [NSMutableSet set];
    }
    return self;
}

- (void)dealloc {
    // Normally close was called, and all this is gone already.
    if (_listener) nw_listener_cancel(_listener);
    [_probe cancel];
    for (RSPipe *pipe in _pipes) dispatch_async(_queue, ^{ [pipe end:YES]; });
}

- (void)setFingerprint:(NSString *)fingerprint {
    NSString *copy = [fingerprint copy];
    dispatch_async(_queue, ^{
        if ([self->_fingerprint isEqualToString:copy]) return;
        self->_fingerprint = copy;
        self->_reported = nil;
        RSLog("Certificate updated");
    });
}

- (void)setEndpoint:(nw_endpoint_t)endpoint {
    dispatch_async(_queue, ^{
        self->_endpoint = endpoint;
        self->_resolved = nil;
    });
}

- (NSArray<nw_endpoint_t> *)endpoints {
    return _resolved ? @[_resolved, _endpoint] : @[_endpoint];
}

- (void)learnFrom:(RSDialer *)dialer {
    if (dialer.problem == RSProblemNone) _resolved = dialer.resolved;
    else if (dialer.problem != RSProblemRefused) _resolved = nil;
}

#pragma mark Probe

- (void)probeForSeconds:(NSTimeInterval)seconds done:(void (^)(RSProblem, NSString *))done {
    dispatch_async(_queue, ^{
        [self->_probe cancel];
        self->_probe = nil;
        if (self->_closed) return;
        [self probe:++self->_probeRun until:uptime() + seconds refused:0 done:done];
    });
}

- (void)probe:(int)run until:(NSTimeInterval)deadline refused:(int)refused done:(void (^)(RSProblem, NSString *))done {
    if (run != _probeRun || _closed) return;
    __weak RSTunnel *weakSelf = self;
    __block __weak RSDialer *weakDialer;
    RSDialer *dialer = [[RSDialer alloc] initWithQueue:_queue endpoints:[self endpoints] expected:_fingerprint done:^(nw_connection_t connection) {
        RSTunnel *me = weakSelf;
        RSDialer *d = weakDialer;
        if (!me || !d || run != me->_probeRun) { if (connection) nw_connection_force_cancel(connection); return; }
        me->_probe = nil;
        [me learnFrom:d];
        RSProblem problem = d.problem;
        NSString *seen = d.presented;
        if (connection) {
            nw_connection_cancel(connection);
            if (!me->_fingerprint) me->_fingerprint = seen;
        } else {
            int no = refused + (problem == RSProblemRefused || problem == RSProblemNotSecure);
            // Every other problem may only be the question "Allow RoomSync to find devices?" that is still on the screen.
            BOOL final = problem == RSProblemIdentity || no > 2;
            if (!final && uptime() < deadline) {
                after(me->_queue, 0.7, ^{ [weakSelf probe:run until:deadline refused:no done:done]; });
                return;
            }
        }
        RSLog("Probe: problem %ld", (long)problem);
        dispatch_async(dispatch_get_main_queue(), ^{ done(problem, seen); });
    }];
    weakDialer = dialer;
    _probe = dialer;
    [dialer start];
}

- (void)cancelProbe {
    dispatch_async(_queue, ^{
        ++self->_probeRun;
        [self->_probe cancel];
        self->_probe = nil;
    });
}

#pragma mark Listener

- (void)open:(void (^)(uint16_t))done {
    dispatch_async(_queue, ^{
        if (self->_closed) return;
        self->_openDone = [done copy];
        int run = ++self->_openRun;
        if (self->_listener && self->_ready) [self checkListener:run]; else [self openWithTry:0 run:run];
    });
}

- (void)opened:(uint16_t)port {
    void (^done)(uint16_t) = _openDone;
    _openDone = nil;
    if (port) _port = port;
    RSLog("Local port %d", port);
    if (done) dispatch_async(dispatch_get_main_queue(), ^{ done(port); });
}

/// It says that it is ready, but the app was stopped for a while: knock and see whether it opens.
- (void)checkListener:(int)run {
    int before = _accepted;
    nw_parameters_t p = nw_parameters_create_secure_tcp(NW_PARAMETERS_DISABLE_PROTOCOL, NW_PARAMETERS_DEFAULT_CONFIGURATION);
    nw_connection_t knock = nw_connection_create(nw_endpoint_create_host("127.0.0.1", [NSString stringWithFormat:@"%d", _port].UTF8String), p);
    if (knock) {
        nw_connection_set_queue(knock, _queue);
        nw_connection_start(knock);
    }
    [self look:30 for:knock since:before run:run];
}

- (void)look:(int)looks for:(nw_connection_t)knock since:(int)before run:(int)run {
    BOOL current = run == _openRun && !_closed, answered = _accepted != before;
    if (current && !answered && looks > 0) {
        after(_queue, 0.05, ^{ [self look:looks - 1 for:knock since:before run:run]; });
        return;
    }
    if (knock) nw_connection_force_cancel(knock);
    if (!current) return;
    if (answered && _ready) { [self opened:_port]; return; }
    RSLogError("The local port is dead; opening it again");
    [self dropListener];
    [self openWithTry:0 run:run];
}

/// The same port several times (iOS may need a moment to free it), only then the others.
- (void)openWithTry:(int)try run:(int)run {
    if (run != _openRun || _closed) return;
    static const NSTimeInterval waits[] = {0, 0.2, 0.4, 0.6, 0.8, 1};
    const int patient = (int)(sizeof waits / sizeof *waits);
    __weak RSTunnel *weakSelf = self;
    // The old listener and its connections must be gone first, or the port still counts as taken.
    if (try == 0 && (_closing > 0 || _pipes.count > 0)) {
        for (RSPipe *pipe in _pipes.allObjects) [pipe end:YES];
        [self waitForClosed:30 run:run];
        return;
    }
    if (try >= patient + kPorts) { RSLogError("No local port could be opened"); [self opened:0]; return; }
    uint16_t home = _port ?: RSTunnelFirstPort;
    uint16_t port = home;
    if (try >= patient) {
        port = (uint16_t)(RSTunnelFirstPort + try - patient);
        if (port == home) { [self openWithTry:try + 1 run:run]; return; }
    }
    after(_queue, try < patient ? waits[try] : 0, ^{
        RSTunnel *me = weakSelf;
        if (!me || run != me->_openRun || me->_closed) return;
        // Two ways to stay on this phone only. The second is there in case an iOS version refuses the first.
        [me listenOn:port byAddress:try % 2 == 0 ready:^(BOOL ready) {
            RSTunnel *inner = weakSelf;
            if (!inner || run != inner->_openRun) return;
            if (ready) [inner opened:port]; else [inner openWithTry:try + 1 run:run];
        }];
    });
}

- (void)waitForClosed:(int)looks run:(int)run {
    if (run != _openRun || _closed) return;
    if ((_closing > 0 || _pipes.count > 0) && looks > 0) {
        __weak RSTunnel *weakSelf = self;
        after(_queue, 0.05, ^{ [weakSelf waitForClosed:looks - 1 run:run]; });
        return;
    }
    _closing = 0;
    [_pipes removeAllObjects];
    [self openWithTry:0 run:run];
}

- (void)listenOn:(uint16_t)port byAddress:(BOOL)byAddress ready:(void (^)(BOOL))answer {
    [self dropListener];
    NSString *portText = [NSString stringWithFormat:@"%d", port];
    nw_parameters_t p = nw_parameters_create_secure_tcp(NW_PARAMETERS_DISABLE_PROTOCOL, ^(nw_protocol_options_t tcp) {
        nw_tcp_options_set_no_delay(tcp, true);
    });
    nw_parameters_set_reuse_local_address(p, true);
    nw_listener_t listener;
    if (byAddress) {
        nw_parameters_set_local_endpoint(p, nw_endpoint_create_host("127.0.0.1", portText.UTF8String));
        listener = nw_listener_create(p);
    } else {
        nw_parameters_set_required_interface_type(p, nw_interface_type_loopback);
        listener = nw_listener_create_with_port(portText.UTF8String, p);
    }
    if (!listener) { answer(NO); return; }
    int run = _listenerRun;
    _listener = listener;
    __block void (^once)(BOOL) = [answer copy];
    __weak RSTunnel *weakSelf = self;
    nw_listener_set_queue(listener, _queue);
    nw_listener_set_state_changed_handler(listener, ^(nw_listener_state_t state, nw_error_t error) {
        RSTunnel *me = weakSelf;
        if (!me) return;
        if (state == nw_listener_state_cancelled && me->_closing > 0) me->_closing--;
        if (run != me->_listenerRun) return;
        void (^reply)(BOOL) = once;
        if (state == nw_listener_state_ready) {
            once = nil;
            // The web view needs this very port.
            me->_ready = nw_listener_get_port(me->_listener) == port;
            if (!me->_ready) [me dropListener];
            if (reply) reply(me->_ready);
        } else if (state == nw_listener_state_failed) {
            once = nil;
            RSLogError("Port %d: error %d", port, error ? nw_error_get_error_code(error) : 0);
            [me dropListener];
            if (reply) reply(NO); else [me openWithTry:0 run:++me->_openRun]; // it worked before
        }
    });
    nw_listener_set_new_connection_handler(listener, ^(nw_connection_t connection) {
        RSTunnel *me = weakSelf;
        if (!me || run != me->_listenerRun) { nw_connection_force_cancel(connection); return; }
        [me accept:connection];
    });
    nw_listener_start(listener);
    after(_queue, 3, ^{
        RSTunnel *me = weakSelf;
        void (^reply)(BOOL) = once;
        once = nil;
        if (me && reply && run == me->_listenerRun) { [me dropListener]; reply(NO); }
    });
}

- (void)dropListener {
    ++_listenerRun;
    _ready = NO;
    if (!_listener) return;
    _closing++;
    nw_listener_cancel(_listener);
    _listener = nil;
}

- (void)accept:(nw_connection_t)local {
    _accepted++;
    __weak RSTunnel *weakSelf = self;
    __block __weak RSPipe *weakPipe;
    __block __weak RSDialer *weakDialer;
    RSPipe *pipe = [[RSPipe alloc] initWithLocal:local queue:_queue gone:^{
        RSTunnel *me = weakSelf;
        RSPipe *it = weakPipe;
        if (me && it) [me->_pipes removeObject:it];
    }];
    // An unknown certificate is never accepted here: without a fingerprint, no certificate matches.
    RSDialer *dialer = [[RSDialer alloc] initWithQueue:_queue endpoints:[self endpoints] expected:_fingerprint ?: @"" done:^(nw_connection_t connection) {
        RSTunnel *me = weakSelf;
        RSDialer *d = weakDialer;
        RSPipe *it = weakPipe;
        if (me && d) {
            [me learnFrom:d];
            if (d.problem == RSProblemIdentity && d.presented) [me report:d.presented];
        }
        if (it) [it connected:connection]; else if (connection) nw_connection_force_cancel(connection);
    }];
    weakPipe = pipe;
    weakDialer = dialer;
    [_pipes addObject:pipe];
    [pipe startWithDialer:dialer];
}

- (void)report:(NSString *)seen {
    // The fingerprint may have been updated while this connection was being made.
    if ([seen isEqualToString:_fingerprint] || [seen isEqualToString:_reported]) return;
    _reported = seen;
    RSLogError("The host shows another certificate");
    dispatch_async(dispatch_get_main_queue(), ^{ [self.delegate tunnel:self sawIdentity:seen]; });
}

- (void)suspend {
    dispatch_async(_queue, ^{ [self stop]; });
}

- (void)stop {
    ++_openRun;
    _openDone = nil;
    [self dropListener];
    for (RSPipe *pipe in _pipes.allObjects) [pipe end:YES];
    RSLog("Tunnel stopped");
}

- (void)close {
    dispatch_async(_queue, ^{
        if (self->_closed) return;
        [self stop];
        self->_closed = YES;
        ++self->_probeRun;
        [self->_probe cancel];
        self->_probe = nil;
    });
}
@end
