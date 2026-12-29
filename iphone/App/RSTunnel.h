// The way from the web view to the host: normally a MacBook, or this very device. WebKit does not take a self-signed
// certificate for WebSockets, so the page is loaded from http://localhost:<port>/ and every connection made there is passed
// on, byte for byte, through TLS to the host. The host proves who it is with the SHA-256 of its certificate and with nothing else.
#import <Foundation/Foundation.h>
#import <Network/Network.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, RSProblem) {
    RSProblemNone = 0,
    RSProblemRefused,      // the MacBook answers, but RoomSync does not run there
    RSProblemUnreachable,  // no way to it: other Wi-Fi, asleep, no Wi-Fi
    RSProblemTimeout,      // no answer
    RSProblemLocalNetwork, // iOS does not let the app use the local network
    RSProblemIdentity,     // another certificate than expected
    RSProblemNotSecure,    // something answers there, but not with TLS
};

/// Port the page is served from. The page's saved settings belong to it, so it is tried first, every time.
extern const uint16_t RSTunnelFirstPort;

@class RSTunnel;

@protocol RSTunnelDelegate <NSObject>
/// While the tunnel is open: the host showed another certificate. Main queue; once per new certificate.
- (void)tunnel:(RSTunnel *)tunnel sawIdentity:(NSString *)fingerprint;
@end

/// All methods may be called on the main queue; all blocks are called there.
@interface RSTunnel : NSObject
@property (nonatomic, weak, nullable) id<RSTunnelDelegate> delegate;

/// Without a fingerprint, the first successful probe decides (trust on first use).
- (instancetype)initWithEndpoint:(nw_endpoint_t)endpoint fingerprint:(nullable NSString *)fingerprint NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

- (void)setFingerprint:(NSString *)fingerprint;
/// The host has moved: new connections go there.
- (void)setEndpoint:(nw_endpoint_t)endpoint;

/// Tries to reach the host, again and again until `seconds` have passed (iOS may still be asking the person for permission).
/// `done` comes exactly once, unless cancelProbe, another probe or close comes first. `fingerprint` = what the host showed.
- (void)probeForSeconds:(NSTimeInterval)seconds done:(void (^)(RSProblem problem, NSString *_Nullable fingerprint))done;
- (void)cancelProbe;

/// Opens the local port, or makes sure that it is open and answers. `port` is 0 when no port could be opened.
/// `done` comes exactly once, unless a newer call, suspend or close comes first.
- (void)open:(void (^)(uint16_t port))done;

/// Before iOS stops the app: ends all connections and frees the port, so that nothing hangs. open: brings it back.
- (void)suspend;

/// For good.
- (void)close;
@end

NS_ASSUME_NONNULL_END
