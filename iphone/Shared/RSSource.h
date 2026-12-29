// Takes the sound of the other apps on this iPhone, as ReplayKit or ScreenCaptureKit delivers it, and sends it to the room
// through RoomSync's own tunnel. Used by the broadcast extension (iOS 16.4 - 26) and by the app itself (iOS 27 and newer).
#import <CoreMedia/CoreMedia.h>
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, RSSourceState) {
    RSSourceConnecting, // also when the connection got lost for a moment
    RSSourceSending,    // the room gets the sound
    RSSourceEnded,      // for good: the room wants something else, or RoomSync cannot be reached. `message` says why.
};

typedef NS_ENUM(NSInteger, RSUnused) { RSUnusedVideo, RSUnusedMicrophone, RSUnusedUnknown };

/// Every few seconds it tells the server, and its log file, what it gets from iOS and what became of it: numbers, no sound.
@interface RSSource : NSObject
/// Name of a file in Library/Caches with the last two runs. Set it before `start`; nil = no file.
@property (nonatomic, copy, nullable) NSString *logName;
/// Something came that is not wanted: it is only counted. Any queue.
- (void)count:(RSUnused)kind;
/// A line for the log file. Any queue.
- (void)log:(NSString *)line;

/// Main queue. `message` is for people, and only there when it has ended. After `stop` nothing more comes.
@property (nonatomic, copy, nullable) void (^onState)(RSSourceState state, NSString *_Nullable message);

/// Once per object, and so is `stop`.
- (void)start;
/// App audio only. May come on any queue, one at a time. Returns quickly and never waits for the network.
- (void)append:(CMSampleBufferRef)sound;
/// Says goodbye to the server, which takes a fraction of a second at most.
- (void)stop;
@end

NS_ASSUME_NONNULL_END
