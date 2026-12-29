#import <UIKit/UIKit.h>
#import "RSRoomFinder.h"
#import "RSTunnel.h"

NS_ASSUME_NONNULL_BEGIN

/// The first screen: which host? Or this very device.
@interface RSPickerViewController : UIViewController
/// `connected`: the host was reached and is the right one; the tunnel knows its certificate.
- (instancetype)initWithFinder:(RSRoomFinder *)finder autoConnect:(BOOL)autoConnect
                     connected:(void (^)(RSRoom *room, RSTunnel *tunnel))connected NS_DESIGNATED_INITIALIZER;
- (instancetype)initWithCoder:(NSCoder *)coder NS_UNAVAILABLE;
- (instancetype)initWithNibName:(nullable NSString *)nib bundle:(nullable NSBundle *)bundle NS_UNAVAILABLE;
- (void)enterForeground;
@end

/// What went wrong and what to do about it, in words for everybody.
void RSDescribeProblem(RSProblem problem, RSRoom *room, NSString *_Nonnull *_Nonnull title, NSString *_Nonnull *_Nonnull text);

/// Asks before a new certificate is trusted for an address.
UIAlertController *RSIdentityQuestion(NSString *room, void (^answer)(BOOL trust));

NS_ASSUME_NONNULL_END
