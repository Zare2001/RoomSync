// How the app and its broadcast extension talk to each other: Darwin notifications, which carry a name and nothing else.
// They need no App Group, reach the other side at once as long as it runs, and are kept until it runs again if it does not.
#import <Foundation/Foundation.h>
#import <notify.h>

NS_ASSUME_NONNULL_BEGIN

static NSString *const RSSignalOn = @"on";     // extension -> app: it runs. Also the answer to "ask".
static NSString *const RSSignalOff = @"off";   // extension -> app: it has ended
static NSString *const RSSignalAsk = @"ask";   // app -> extension: are you there?
static NSString *const RSSignalStop = @"stop"; // app -> extension: end it
static NSString *const RSBroadcastSuffix = @".broadcast"; // of the extension's bundle id, after the app's

/// The app's bundle id is part of the name, so both sides find the same one whatever the installer has chosen.
static inline NSString *RSSignalName(NSString *signal) {
    NSString *app = NSBundle.mainBundle.bundleIdentifier ?: @"";
    if ([app hasSuffix:RSBroadcastSuffix]) app = [app substringToIndex:app.length - RSBroadcastSuffix.length];
    return [NSString stringWithFormat:@"%@.capture.%@", app, signal];
}

/// Nothing depends on the App Group. It is there because some developers got no sound buffers from iOS without one.
/// Returns whether iOS gave it to this process.
static inline BOOL RSAppGroupIsThere(void) {
    NSString *app = NSBundle.mainBundle.bundleIdentifier ?: @"";
    if ([app hasSuffix:RSBroadcastSuffix]) app = [app substringToIndex:app.length - RSBroadcastSuffix.length];
    return [NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:[@"group." stringByAppendingString:app]] != nil;
}

static inline void RSSignalSend(NSString *signal) { notify_post(RSSignalName(signal).UTF8String); }

/// `heard` comes on the main queue. Give the result to notify_cancel, unless it is NOTIFY_TOKEN_INVALID.
static inline int RSSignalListen(NSString *signal, dispatch_block_t heard) {
    int token = NOTIFY_TOKEN_INVALID;
    if (notify_register_dispatch(RSSignalName(signal).UTF8String, &token, dispatch_get_main_queue(), ^(int which) { (void)which; heard(); }) != NOTIFY_STATUS_OK) return NOTIFY_TOKEN_INVALID;
    return token;
}

NS_ASSUME_NONNULL_END
