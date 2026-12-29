#import <UIKit/UIKit.h>
#import "RSRoom.h"
#import "RSTunnel.h"

NS_ASSUME_NONNULL_BEGIN

/// The RoomSync page of one host. When that is this very device (room.own), leaving ends the room for everybody.
@interface RSRoomViewController : UIViewController
- (instancetype)initWithRoom:(RSRoom *)room tunnel:(RSTunnel *)tunnel leave:(void (^)(void))leave NS_DESIGNATED_INITIALIZER;
- (instancetype)initWithCoder:(NSCoder *)coder NS_UNAVAILABLE;
- (instancetype)initWithNibName:(nullable NSString *)nib bundle:(nullable NSBundle *)bundle NS_UNAVAILABLE;

/// The announcements in the network: this MacBook may have a new certificate.
- (void)roomsFound:(NSArray<RSRoom *> *)rooms;
- (void)touched;
- (void)becomeActive;
- (void)resignActive;
- (void)enterForeground;
- (void)enterBackground;
/// Ends sound, connections and everything else. Call it before letting go of the controller.
- (void)close;
@end

NS_ASSUME_NONNULL_END
