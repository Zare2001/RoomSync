// The screen broadcast "RoomSync" (iOS 16.4 - 26): iOS starts it, with a process of its own, when the person chooses it in
// Apple's picker, and hands it the picture and sound of the whole iPhone. Only the sound is used.
#import <ReplayKit/ReplayKit.h>

NS_ASSUME_NONNULL_BEGIN

@interface RSBroadcast : RPBroadcastSampleHandler
@end

NS_ASSUME_NONNULL_END
