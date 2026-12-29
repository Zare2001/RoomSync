#import "RSRoom.h"

NS_ASSUME_NONNULL_BEGIN

/// Looks for hosts that announce "_roomsync._tcp". The room of this device itself is left out. Main queue only.
@interface RSRoomFinder : NSObject
@property (nonatomic, readonly, copy) NSArray<RSRoom *> *rooms; // the last used first, then by name
/// iOS refused more than once in a row: it is not only the question that is still on the screen.
@property (nonatomic, readonly) BOOL denied;
@property (nonatomic, copy, nullable) void (^onChange)(void);
/// While a room is open, the places on a hotspot are not asked: that would only cost Wi-Fi.
@property (nonatomic) BOOL inRoom;

/// Starts, or starts afresh. Rooms that are already known stay in the list until the new search has had its time.
- (void)start;
/// Starts afresh if nothing was found so far; for the moment the person has answered iOS's question.
- (void)startIfEmpty;
- (void)stop;
@end

NS_ASSUME_NONNULL_END
