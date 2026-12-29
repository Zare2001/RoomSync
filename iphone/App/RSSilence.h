#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Why the app has to go on behind other apps and while the phone is locked.
typedef NS_OPTIONS(NSUInteger, RSSilenceReason) {
    RSSilenceHost = 1 << 0,    // this device is the host
    RSSilenceCapture = 1 << 1, // the sound of its other apps goes to the room, through this app
};

/// Posted on the main queue when `alive` changes.
extern NSNotificationName const RSSilenceDidChange;

/// iOS lets an app go on as long as it plays sound, and this plays silence. Main queue only.
@interface RSSilence : NSObject
@property (class, nonatomic, readonly) RSSilence *shared;
/// As far as one can know. NO: iOS will stop the app soon after it leaves the screen.
@property (nonatomic, readonly) BOOL alive;
/// The page has the microphone open. The silence then keeps out of the way as long as the app is on the screen, where it is not needed.
@property (nonatomic) BOOL yields;
/// It plays while there is any reason.
- (void)want:(BOOL)want because:(RSSilenceReason)reason;
@end

NS_ASSUME_NONNULL_END
