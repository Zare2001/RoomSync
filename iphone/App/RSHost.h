// This iPhone as the host: the same RoomSync server as on a Mac runs inside the app, in Node.js for iOS (Server/phone-host.js).
// Node starts once per process and then stays; hosting is switched on and off inside it. Main queue only.
#import <Foundation/Foundation.h>
#import "RSHostLogic.h"

NS_ASSUME_NONNULL_BEGIN

@interface RSHost : NSObject
@property (class, nonatomic, readonly) RSHost *shared;
/// What the person calls this room. Without a choice: "iPhone". nil = back to that.
@property (class, nonatomic, copy, null_resettable) NSString *roomName;
/// This device was the host the last time the app was used, and starting it did not end the app.
@property (class, nonatomic) BOOL hostedLast;
/// Creates the Music folder, so that Files and the Finder show it from the first day.
+ (void)prepareFolders;

@property (nonatomic, readonly) RSHostState state;
@property (nonatomic, readonly) uint16_t port;                          // these three as of the last time it was running
@property (nonatomic, readonly, copy, nullable) NSString *fingerprint;
@property (nonatomic, readonly) NSInteger clients;                      // devices in the room besides this one
/// When failed: why, in words for everybody.
@property (nonatomic, readonly, copy, nullable) NSString *problem;
/// Node has ended. Only opening the app again helps.
@property (nonatomic, readonly) BOOL finished;
/// Other iPhones cannot find the room, because Local Network is off. Address and QR code still work.
@property (nonatomic, readonly) BOOL hidden;
/// After every change of the above.
@property (nonatomic, copy, nullable) void (^onChange)(void);

- (void)start;
- (void)stop;
/// On every return to the screen: iOS may have stopped the app, and with it the port and the announcement.
- (void)wake;
/// The name of the room or its certificate says that it is the one of this device.
- (BOOL)isOwnRoom:(NSString *)name fingerprint:(nullable NSString *)fingerprint;
@end

NS_ASSUME_NONNULL_END
