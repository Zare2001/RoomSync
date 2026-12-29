#import "RSRoom.h"

@implementation RSRoom

- (instancetype)initWithName:(NSString *)name host:(NSString *)host port:(uint16_t)port endpoint:(nw_endpoint_t)endpoint fingerprint:(NSString *)fingerprint {
    if ((self = [super init])) {
        _name = [name copy];
        _host = [host copy];
        _port = port;
        _endpoint = endpoint;
        _fingerprint = [fingerprint copy];
    }
    return self;
}

+ (instancetype)foundWithName:(NSString *)name endpoint:(nw_endpoint_t)endpoint fingerprint:(NSString *)fingerprint phone:(BOOL)phone {
    RSRoom *room = [[self alloc] initWithName:name host:nil port:0 endpoint:endpoint fingerprint:fingerprint];
    room->_phone = phone;
    return room;
}

+ (instancetype)addressWithHost:(NSString *)host port:(uint16_t)port {
    NSString *portText = [NSString stringWithFormat:@"%d", port];
    return [[self alloc] initWithName:host host:host port:port
                             endpoint:nw_endpoint_create_host(host.UTF8String, portText.UTF8String) fingerprint:nil];
}

+ (instancetype)hotspotWithHost:(NSString *)host port:(uint16_t)port phone:(BOOL)phone {
    NSString *portText = [NSString stringWithFormat:@"%d", port];
    NSString *name = phone ? @"iPhone with the hotspot" : [@"RoomSync at " stringByAppendingString:host];
    RSRoom *room = [[self alloc] initWithName:name host:host port:port endpoint:nw_endpoint_create_host(host.UTF8String, portText.UTF8String) fingerprint:nil];
    room->_phone = phone;
    room->_hotspot = YES;
    return room;
}

+ (instancetype)ownWithName:(NSString *)name port:(uint16_t)port fingerprint:(NSString *)fingerprint {
    NSString *portText = [NSString stringWithFormat:@"%d", port];
    RSRoom *room = [[self alloc] initWithName:name host:@"127.0.0.1" port:port
                                     endpoint:nw_endpoint_create_host("127.0.0.1", portText.UTF8String) fingerprint:fingerprint];
    room->_phone = room->_own = YES;
    return room;
}

- (BOOL)found { return _host == nil; }
- (NSString *)key { return _host ? [NSString stringWithFormat:@"%@:%d", _host, _port] : _name; }
@end

static NSString *const kPins = @"certificates";
static NSString *const kLast = @"lastRoom";

@implementation RSTrustStore

+ (NSDictionary *)dictionary:(NSString *)key {
    return [NSUserDefaults.standardUserDefaults dictionaryForKey:key] ?: @{};
}

+ (NSString *)pinKey:(RSRoom *)room { return [(room.found ? @"name " : @"address ") stringByAppendingString:room.key]; }

+ (NSString *)fingerprintForRoom:(RSRoom *)room {
    if (room.fingerprint) return room.fingerprint;
    NSString *pin = [self dictionary:kPins][[self pinKey:room]];
    return [pin isKindOfClass:NSString.class] ? pin : nil;
}

+ (void)setFingerprint:(NSString *)fingerprint forRoom:(RSRoom *)room {
    if (room.fingerprint) return; // its announcement counts, not our memory
    NSMutableDictionary *pins = [[self dictionary:kPins] mutableCopy];
    pins[[self pinKey:room]] = fingerprint;
    [NSUserDefaults.standardUserDefaults setObject:pins forKey:kPins];
}

+ (void)rememberRoom:(RSRoom *)room fingerprint:(NSString *)fingerprint {
    NSMutableDictionary *last = [NSMutableDictionary dictionaryWithObject:room.name forKey:@"name"];
    if (room.host) { last[@"host"] = room.host; last[@"port"] = @(room.port); }
    if (fingerprint) last[@"certificate"] = fingerprint;
    [NSUserDefaults.standardUserDefaults setObject:last forKey:kLast];
}

+ (BOOL)isLastRoom:(RSRoom *)room {
    NSDictionary *last = [self dictionary:kLast];
    if (last.count == 0) return NO;
    // The same certificate is the same MacBook, also when it was joined by address or was given a new name since.
    if (room.fingerprint && [last[@"certificate"] isEqual:room.fingerprint]) return YES;
    if (room.host) return [last[@"host"] isEqual:room.host] && [last[@"port"] isEqual:@(room.port)];
    return !last[@"host"] && [last[@"name"] isEqual:room.name];
}

+ (RSRoom *)lastAddress {
    NSDictionary *last = [self dictionary:kLast];
    NSString *host = last[@"host"];
    NSNumber *port = last[@"port"];
    if (![host isKindOfClass:NSString.class] || ![port isKindOfClass:NSNumber.class]) return nil;
    return [RSRoom addressWithHost:host port:port.unsignedShortValue];
}
@end
