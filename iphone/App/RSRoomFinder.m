#import "RSRoomFinder.h"
#import "RSAddress.h"
#import "RSHost.h"
#import "RSLog.h"
#import <UIKit/UIKit.h>
#import <arpa/inet.h>
#import <dns_sd.h>
#import <fcntl.h>
#import <ifaddrs.h>
#import <net/if.h>
#import <poll.h>
#import <sys/socket.h>

@implementation RSRoomFinder {
    nw_browser_t _browser;
    int _run; // callbacks of older searches are ignored
    NSMutableDictionary<NSString *, RSRoom *> *_found;
    BOOL _settled; // this search has replaced what the one before it had found
    int _denials, _deniedRun;
    NSArray<RSRoom *> *_hotspot; // where announcements may not get through
    NSTimeInterval _started;
}

- (instancetype)init {
    if ((self = [super init])) {
        _found = [NSMutableDictionary dictionary];
        _rooms = @[];
        _hotspot = @[];
    }
    return self;
}

- (void)dealloc {
    if (_browser) nw_browser_cancel(_browser);
}

- (BOOL)denied { return _denials > 1; }

- (void)stop {
    ++_run;
    if (_browser) nw_browser_cancel(_browser);
    _browser = nil;
}

- (void)start {
    [self stop];
    int run = _run;
    _started = NSProcessInfo.processInfo.systemUptime;
    _found = [NSMutableDictionary dictionary];
    _settled = NO;
    nw_browse_descriptor_t what = nw_browse_descriptor_create_bonjour_service("_roomsync._tcp", NULL);
    nw_browse_descriptor_set_include_txt_record(what, true);
    // Without "peer to peer": looking for devices beside the Wi-Fi would disturb the sound that comes over the Wi-Fi.
    nw_parameters_t how = nw_parameters_create_secure_tcp(NW_PARAMETERS_DISABLE_PROTOCOL, NW_PARAMETERS_DEFAULT_CONFIGURATION);
    nw_browser_t browser = nw_browser_create(what, how);
    if (!browser) { RSLogError("Could not look for rooms"); return; }
    _browser = browser;
    __weak RSRoomFinder *weakSelf = self;
    nw_browser_set_queue(browser, dispatch_get_main_queue());
    nw_browser_set_browse_results_changed_handler(browser, ^(nw_browse_result_t before, nw_browse_result_t now, bool complete) {
        RSRoomFinder *me = weakSelf;
        if (!me || run != me->_run) return;
        nw_browse_result_change_t change = nw_browse_result_get_changes(before, now);
        if (before && (change & nw_browse_result_change_result_removed)) [me forget:before];
        else if (now) [me add:now];
        if (complete) { me->_denials = 0; [me settle]; }
    });
    nw_browser_set_state_changed_handler(browser, ^(nw_browser_state_t state, nw_error_t error) {
        RSRoomFinder *me = weakSelf;
        if (!me || run != me->_run) return;
        int code = error ? nw_error_get_error_code(error) : 0;
        RSLog("Looking for rooms: state %d, error %d", (int)state, code);
        if (state == nw_browser_state_ready) {
            // "Ready" comes even when iOS is about to refuse. Only when nothing follows is the search allowed.
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                RSRoomFinder *later = weakSelf;
                if (!later || run != later->_run || later->_deniedRun == run || later->_denials == 0) return;
                later->_denials = 0;
                if (later.onChange) later.onChange();
            });
        }
        if (state != nw_browser_state_waiting && state != nw_browser_state_failed) return;
        if (error && nw_error_get_error_domain(error) == nw_error_domain_dns && code == kDNSServiceErr_PolicyDenied) {
            me->_denials++;
            me->_deniedRun = run;
            me->_rooms = @[];
            if (me.onChange) me.onChange();
        }
        [me restartAfter:3 ifStill:run];
    });
    nw_browser_start(browser);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        RSRoomFinder *me = weakSelf;
        if (me && run == me->_run) [me settle];
    });
    // Wi-Fi loses some of these questions. As long as nothing was found, ask again.
    [self restartAfter:12 ifStill:run];
    [self lookOnHotspot:run];
}

- (void)startIfEmpty {
    if (_found.count == 0 && (!_browser || NSProcessInfo.processInfo.systemUptime - _started > 2)) [self start];
}

- (void)restartAfter:(int)seconds ifStill:(int)run {
    __weak RSRoomFinder *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, seconds * (int64_t)NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        RSRoomFinder *me = weakSelf;
        if (!me || run != me->_run || me->_found.count > 0) return;
        // Not while iOS is asking the person whether this may be done at all.
        if (UIApplication.sharedApplication.applicationState == UIApplicationStateActive) [me start]; else [me restartAfter:2 ifStill:run];
    });
}

#pragma mark Personal hotspot

/// Which of these take a connection to RoomSync's port? Waits at most 1.2 seconds; not on the main queue.
static NSArray<NSString *> *whoAnswers(const uint32_t *places, int count, uint16_t port) {
    struct pollfd waiting[13];
    for (int i = 0; i < count; i++) {
        struct sockaddr_in to = {.sin_len = sizeof to, .sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(places[i])};
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        waiting[i] = (struct pollfd){.fd = fd, .events = POLLOUT};
        if (fd < 0) continue;
        fcntl(fd, F_SETFL, O_NONBLOCK);
        connect(fd, (const struct sockaddr *)&to, sizeof to);
    }
    NSMutableArray<NSString *> *found = [NSMutableArray array];
    usleep(200000); // most answer within this; then one more look at the slow ones
    for (int look = 0; look < 2; look++) {
        if (poll(waiting, (nfds_t)count, look ? 1000 : 0) <= 0) continue;
        for (int i = 0; i < count; i++) {
            if (waiting[i].fd < 0 || !waiting[i].revents) continue;
            int problem = 0;
            socklen_t size = sizeof problem;
            if (getsockopt(waiting[i].fd, SOL_SOCKET, SO_ERROR, &problem, &size) == 0 && !problem && (waiting[i].revents & POLLOUT) && !(waiting[i].revents & (POLLERR | POLLHUP))) {
                struct in_addr a = {.s_addr = htonl(places[i])};
                char text[INET_ADDRSTRLEN];
                if (inet_ntop(AF_INET, &a, text, sizeof text)) [found addObject:@(text)];
            }
            close(waiting[i].fd);
            waiting[i].fd = -1;
        }
    }
    for (int i = 0; i < count; i++) if (waiting[i].fd >= 0) close(waiting[i].fd);
    return found;
}

- (void)lookOnHotspot:(int)run {
    if (run != _run) return;
    uint32_t places[13];
    int count = 0;
    struct ifaddrs *list = NULL;
    if (!_inRoom && getifaddrs(&list) == 0) {
        for (struct ifaddrs *i = list; i && !count; i = i->ifa_next) {
            if (!i->ifa_addr || i->ifa_addr->sa_family != AF_INET || !(i->ifa_flags & IFF_UP)) continue;
            count = RSHotspotPeers(ntohl(((const struct sockaddr_in *)(const void *)i->ifa_addr)->sin_addr.s_addr), places);
        }
        freeifaddrs(list);
    }
    __weak RSRoomFinder *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 6 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [weakSelf lookOnHotspot:run]; });
    if (!count) {
        if (_hotspot.count && !_inRoom) { _hotspot = @[]; [self settle]; }
        return;
    }
    NSData *copy = [NSData dataWithBytes:places length:sizeof(uint32_t) * (size_t)count];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSArray<NSString *> *hosts = whoAnswers(copy.bytes, count, 8443);
        dispatch_async(dispatch_get_main_queue(), ^{
            RSRoomFinder *me = weakSelf;
            if (!me || run != me->_run) return;
            if ([hosts isEqualToArray:[me->_hotspot valueForKey:@"host"]]) return;
            RSLog("On the hotspot: %d", (int)hosts.count);
            NSMutableArray<RSRoom *> *rooms = [NSMutableArray array];
            for (NSString *host in hosts) [rooms addObject:[RSRoom hotspotWithHost:host port:8443 phone:[host isEqualToString:@"172.20.10.1"]]];
            me->_hotspot = rooms;
            [me settle];
        });
    });
}

static NSString *nameOf(nw_browse_result_t result) {
    nw_endpoint_t endpoint = nw_browse_result_copy_endpoint(result);
    if (!endpoint || nw_endpoint_get_type(endpoint) != nw_endpoint_type_bonjour_service) return nil;
    const char *name = nw_endpoint_get_bonjour_service_name(endpoint);
    return name ? [NSString stringWithUTF8String:name] : nil;
}

- (void)add:(nw_browse_result_t)result {
    NSString *name = nameOf(result);
    if (name.length == 0) return;
    __block NSString *fingerprint = nil;
    __block BOOL phone = NO;
    nw_txt_record_t txt = nw_browse_result_copy_txt_record_object(result);
    if (txt && nw_txt_record_is_dictionary(txt)) {
        nw_txt_record_access_key(txt, "fp", ^bool(const char *key, const nw_txt_record_find_key_t found, const uint8_t *value, const size_t length) {
            (void)key;
            char hex[RS_FINGERPRINT_LEN + 1];
            if (found != nw_txt_record_find_key_non_empty_value || !RSFingerprintNormalize((const char *)value, length, hex)) return false;
            fingerprint = @(hex);
            return true;
        });
        nw_txt_record_access_key(txt, "kind", ^bool(const char *key, const nw_txt_record_find_key_t found, const uint8_t *value, const size_t length) {
            (void)key;
            phone = found == nw_txt_record_find_key_non_empty_value && length == 5 && memcmp(value, "phone", 5) == 0;
            return true;
        });
    }
    // The announcement can arrive before its text; this is called again then.
    if (!fingerprint) RSLog("A room without a certificate so far");
    _found[name] = [RSRoom foundWithName:name endpoint:nw_browse_result_copy_endpoint(result) fingerprint:fingerprint phone:phone];
}

- (void)forget:(nw_browse_result_t)result {
    NSString *name = nameOf(result);
    if (name) [_found removeObjectForKey:name];
}

/// Shows what was found. An empty result right after a restart says nothing yet.
- (void)settle {
    if (!_settled && _found.count == 0 && _hotspot.count == 0 && _rooms.count > 0) {
        _settled = YES;
        __weak RSRoomFinder *weakSelf = self;
        int run = _run;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            RSRoomFinder *me = weakSelf;
            if (me && run == me->_run) [me settle];
        });
        return;
    }
    _settled = YES;
    NSMutableArray<RSRoom *> *others = [NSMutableArray array];
    for (RSRoom *room in _found.allValues) if (![RSHost.shared isOwnRoom:room.name fingerprint:room.fingerprint]) [others addObject:room];
    if (others.count == 0) [others addObjectsFromArray:_hotspot]; // an announced room has a name, and may be the same one
    _rooms = [others sortedArrayUsingComparator:^NSComparisonResult(RSRoom *a, RSRoom *b) {
        BOOL lastA = [RSTrustStore isLastRoom:a], lastB = [RSTrustStore isLastRoom:b];
        if (lastA != lastB) return lastA ? NSOrderedAscending : NSOrderedDescending;
        return [a.name localizedStandardCompare:b.name];
    }];
    if (_onChange) _onChange();
}
@end
