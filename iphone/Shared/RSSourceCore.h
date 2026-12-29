// The sound of the other apps on this iPhone, on its way to RoomSync: converted, numbered, cut into frames and sent through
// the app's own tunnel. Plain C, so that all of it can be tested on a computer against a real RoomSync server.
//
// Why a WebSocket client of its own instead of Apple's: the server accepts this socket only with exactly
// "Host: localhost:<port>" and "Origin: http://localhost:<port>", the peer is always 127.0.0.1 inside this very phone
// (no TLS, no App Transport Security, no DNS, no permission for the local network), and it needs next to no memory.
#ifndef RSSourceCore_h
#define RSSourceCore_h
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// MARK: Converting

typedef struct {
    double rate;
    int channels;
    int bits;             // 16, 24 or 32 of whole numbers; 32 or 64 of floating point
    int bytesPerSample;   // how far apart, for example 4 for 24 bits in 32
    bool isFloat, bigEndian;
    bool planar;          // one buffer per channel instead of one for all
} RSSoundFormat;

bool RSSoundFormatIsUsable(const RSSoundFormat *format);
/// To Int16, stereo, interleaved, this machine's byte order (which is little endian). One channel goes to both sides; of
/// more than two, the first two are taken. `planes`: one pointer, or one per channel when planar.
void RSConvert(const RSSoundFormat *format, const void *const *planes, size_t frames, int16_t *out);

/// How the sound is said to be laid out, and what the buffers really look like.
typedef struct {
    double rate;
    uint32_t channels, bits, bytesPerFrame; // bytesPerFrame: of one channel when split; 0 = not said
    bool isFloat, bigEndian, split;         // split: not interleaved
} RSSoundDescription;
typedef struct { const void *data; size_t bytes; uint32_t channels; } RSSoundBuffer;
/// Fills in the last three and returns NULL, or says in words why it cannot be. `samples`: 0 = not said, then the bytes
/// decide. One buffer that is said to be split holds the channels one after the other.
const char *RSLayOut(const RSSoundDescription *d, const RSSoundBuffer *buffers, int count, size_t samples,
                     RSSoundFormat *format, const void *planes[2], size_t *frames);

// MARK: Numbering

/// Gives every sample a number on the source's own time line. The stamps are noisy and the clock behind them is not exactly
/// the clock of the samples, so consecutive buffers stay seamless while the stamp is about right, and the line follows slowly.
typedef struct {
    double rate, base;  // the stamp, in seconds, that belongs to number 0
    int64_t next;       // number of the next sample
    bool started;
    int odd;            // how many stamps in a row were a little off, all in the same direction
    double oddLeast;    // samples, the smallest of them
} RSNumbering;

/// Number of the first of `frames` samples stamped `seconds` (NAN = unknown). Never smaller than anything given out before.
int64_t RSNumber(RSNumbering *n, double rate, double seconds, size_t frames);

// MARK: Sending

enum { RSHeaderBytes = 24, RSMaxFrames = 1024, RSFrameBytes = RSHeaderBytes + 4 * RSMaxFrames };
extern const uint16_t RSSourceFirstPort;
extern const int RSSourcePorts;

typedef enum {
    RSCoreConnecting, // also when a connection got lost
    RSCoreSending,    // the server takes the sound
    RSCoreRefused,    // over: the server said why
    RSCoreLost,       // over: RoomSync could not be reached for some seconds, or `text` = what it answered
} RSCoreState;

typedef enum { RSTextOther, RSTextOk, RSTextStop } RSTextKind;

typedef struct {
    void *context;
    /// A message of the server. Called on the core's thread.
    RSTextKind (*text)(void *context, const char *bytes, size_t length);
    /// `text`: the last "stop" message, as it came, or NULL. Called on the core's thread, only when something changed.
    /// After Refused or Lost nothing more comes.
    void (*state)(void *context, RSCoreState state, const char *text, size_t length);
} RSCoreHooks;

typedef struct RSCore RSCore;

/// `patience`: seconds without a connection after which it gives up. NULL when there is no memory or no thread.
RSCore *RSCoreStart(RSCoreHooks hooks, uint16_t firstPort, int ports, double patience);
/// Sound, from one thread at a time. Never waits for the network; what cannot be sent in time is dropped, the oldest first.
/// Returns false when the format is not usable.
bool RSCorePush(RSCore *core, const RSSoundFormat *format, const void *const *planes, size_t frames, double seconds);
/// Says goodbye and frees everything. No hook is called any more once this returns. Not from within a hook, not during a push.
void RSCoreStop(RSCore *core);

/// A text message (valid UTF-8, at most RSMaxText bytes) for the server, from any thread. Goes out between the sound, or as
/// soon as the server takes sound. The last few are kept until then.
bool RSCoreSay(RSCore *core, const char *text, size_t length);
enum { RSMaxText = 2000 };

typedef struct {
    uint64_t sent, dropped, connections;
    uint64_t early; // frames that came while the server did not take any
    int waiting;
    bool open;      // it takes them now
    int peak;       // 0 ... 32768, since the last time this was asked, whether it was sent or not
} RSCoreCounts;
RSCoreCounts RSCoreCount(RSCore *core);

#ifdef __cplusplus
}
#endif
#endif
