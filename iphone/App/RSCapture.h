// "Play this iPhone's own sound in the room": what the Spotify app or another music app plays here goes to every speaker.
// iOS 16.4 - 26: Apple's screen broadcast, with the extension in Broadcast/. iOS 27 and newer: ScreenCaptureKit in the app itself.
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/// Main queue only. One object for as long as the app runs.
@interface RSCapture : NSObject
/// Whether this iPhone and this copy of the app can do it: goes into roomsyncApp.capture.
@property (class, nonatomic, readonly, getter=isAvailable) BOOL available;

@property (nonatomic, readonly) BOOL on;

/// `on`: it runs. Until NO comes, the app has to stay alive behind other apps (RSSilence) with its tunnel open, because the
/// sound goes through it. `message` is for people: why it ended or did not start. nil when there is nothing to say, for
/// instance because iOS has said it already. NO may also come twice in a row, with a message about a start that failed.
@property (nonatomic, copy, nullable) void (^onChange)(BOOL on, NSString *_Nullable message);

/// Shows Apple's picker. Nothing comes back when the person closes it on iOS 16.4 - 26: iOS does not tell.
- (void)startFrom:(UIView *)view;
- (void)stop;

/// Asks a broadcast that may still run, or may have ended unnoticed. The object does so by itself when it is made and when
/// the app comes to the screen; call it whenever in doubt.
- (void)check;
@end

NS_ASSUME_NONNULL_END
