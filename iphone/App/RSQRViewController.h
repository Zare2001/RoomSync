#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/// Reads the code on the MacBook's RoomSync page. Closes itself, then calls `found` with an address of the home network.
@interface RSQRViewController : UIViewController
- (instancetype)initWithFound:(void (^)(NSString *host, uint16_t port))found NS_DESIGNATED_INITIALIZER;
- (instancetype)initWithCoder:(NSCoder *)coder NS_UNAVAILABLE;
- (instancetype)initWithNibName:(nullable NSString *)nib bundle:(nullable NSBundle *)bundle NS_UNAVAILABLE;
@end

NS_ASSUME_NONNULL_END
