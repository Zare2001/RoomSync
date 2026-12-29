#import "AppDelegate.h"
#import "RSHost.h"
#import "RSLog.h"
#import <AVFoundation/AVFoundation.h>

@implementation AppDelegate

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    (void)application; (void)options;
    // Only what kind of app this is, not activated: WebKit has its own audio session, and an active one here could
    // interrupt it. The page asks for "playback" itself, which is what makes it audible with the silent switch on.
    // While this device is the host, RSSilence has an active one that interrupts nobody.
    NSError *error = nil;
    if (![AVAudioSession.sharedInstance setCategory:AVAudioSessionCategoryPlayback error:&error]) RSLogError("Audio category: %{public}@", error);
    [RSHost prepareFolders];
    RSLog("RoomSync started");
    return YES;
}

// The windows are the scene delegate's; Info.plist (UIApplicationSceneManifest) names it.
@end
