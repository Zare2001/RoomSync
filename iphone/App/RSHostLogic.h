// Pure C, so that it can be tested on any computer: what the app and its Node engine say to each other, cut into lines,
// and what follows from it. Nothing here waits, sends or draws; RSHost does.
#ifndef RS_HOST_LOGIC_H
#define RS_HOST_LOGIC_H
#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/// Cuts a stream of bytes into lines, however it arrives in pieces. Empty lines are left out; so is a line that is too long,
/// whole, and the next one counts again.
typedef struct {
    char *bytes;
    size_t length, room;
    bool skipping;
} RSLines;

#define RS_LINE_MAX (1024 * 1024)

/// `line` is not zero-terminated and only valid during the call.
void RSLinesAdd(RSLines *lines, const char *bytes, size_t length, void (*line)(const char *text, size_t length, void *context), void *context);
void RSLinesFree(RSLines *lines);

typedef enum { RSHostOff, RSHostStarting, RSHostRunning, RSHostStopping, RSHostFailed } RSHostState;

typedef enum {
    RSHostWantStart, RSHostWantStop,
    RSHostWantWake,   // the app may have been stopped by iOS for a while
    RSHostSaysReady, RSHostSaysRunning, RSHostSaysStopped, RSHostSaysError,
    RSHostTick,       // once a second. Seconds in which iOS had stopped the app do not count, and so nothing is "too late" because of them.
    RSHostEnded,      // Node is gone, and it starts only once per process
} RSHostEvent;

/// What to do after an event; bits.
enum { RSHostDoLaunch = 1, RSHostDoStart = 2, RSHostDoStop = 4, RSHostDoWake = 8, RSHostTimedOut = 16 };

typedef struct {
    RSHostState state;
    bool launched, ready;
    bool dead;     // for ever, in this process
    bool asked;    // 'start' was sent and not answered yet
    bool closing;  // 'stop' was sent and not answered yet
    bool waking;   // 'wake' was sent and not answered yet
    int left;      // ticks until an answer is overdue; 0 = none is awaited
} RSHostMachine;

/// All zeros is the beginning.
unsigned RSHostStep(RSHostMachine *machine, RSHostEvent event);

#ifdef __cplusplus
}
#endif
#endif
