#import <Foundation/Foundation.h>
#import <Network/Network.h>

NS_ASSUME_NONNULL_BEGIN

/// A device that runs RoomSync, normally a MacBook. Either found in the network (then its announcement says which certificate
/// it has), or an address that was scanned or typed (then the first certificate seen there counts), or this very device.
@interface RSRoom : NSObject
@property (nonatomic, readonly, copy) NSString *name;
@property (nonatomic, readonly, copy, nullable) NSString *host; // only for addresses
@property (nonatomic, readonly) uint16_t port;
@property (nonatomic, readonly, copy, nullable) NSString *fingerprint; // only as announced
@property (nonatomic, readonly) nw_endpoint_t endpoint;
@property (nonatomic, readonly) BOOL found; // through Bonjour
@property (nonatomic, readonly) BOOL phone; // the host is an iPhone, as far as known
@property (nonatomic, readonly) BOOL own;   // the host is this device
@property (nonatomic, readonly) BOOL hotspot; // an address that answered on a personal hotspot; nobody typed it
/// "192.168.1.20:8443"; for found rooms their name.
@property (nonatomic, readonly) NSString *key;

+ (instancetype)foundWithName:(NSString *)name endpoint:(nw_endpoint_t)endpoint fingerprint:(nullable NSString *)fingerprint phone:(BOOL)phone;
+ (instancetype)addressWithHost:(NSString *)host port:(uint16_t)port;
+ (instancetype)hotspotWithHost:(NSString *)host port:(uint16_t)port phone:(BOOL)phone;
+ (instancetype)ownWithName:(NSString *)name port:(uint16_t)port fingerprint:(NSString *)fingerprint;
@end

/// What the app remembers: the last room, and the certificates of addresses.
@interface RSTrustStore : NSObject
+ (nullable NSString *)fingerprintForRoom:(RSRoom *)room;
+ (void)setFingerprint:(NSString *)fingerprint forRoom:(RSRoom *)room;

+ (void)rememberRoom:(RSRoom *)room fingerprint:(nullable NSString *)fingerprint;
/// True when this is the room the app was in last.
+ (BOOL)isLastRoom:(RSRoom *)room;
/// The last room, if it was an address. A found room has to be found again.
+ (nullable RSRoom *)lastAddress;
@end

NS_ASSUME_NONNULL_END
