#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Announces the room of this iPhone as "_roomsync._tcp", so that other iPhones find it. Main queue only.
@interface RSAnnouncer : NSObject
/// As it is in the network now. Differs from the name asked for when that was taken: "iPhone (2)". nil = not announced.
@property (nonatomic, readonly, copy, nullable) NSString *name;
/// iOS refused more than once in a row. The room works all the same: by address and by QR code.
@property (nonatomic, readonly) BOOL denied;
@property (nonatomic, copy, nullable) void (^onChange)(void);

/// The same as before changes nothing, unless `anew`: iOS drops the announcement while the app is stopped, without a word.
- (void)announce:(NSString *)name port:(uint16_t)port fingerprint:(NSString *)fingerprint anew:(BOOL)anew;
- (void)stop;
@end

NS_ASSUME_NONNULL_END
