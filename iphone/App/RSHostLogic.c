#include "RSHostLogic.h"
#include <stdlib.h>
#include <string.h>

// Lines

static bool keep(RSLines *l, const char *bytes, size_t length) {
    if (l->length + length > RS_LINE_MAX) return false;
    if (l->length + length > l->room) {
        size_t room = l->room ? l->room : 1024;
        while (room < l->length + length) room *= 2;
        char *more = realloc(l->bytes, room);
        if (!more) return false;
        l->bytes = more;
        l->room = room;
    }
    memcpy(l->bytes + l->length, bytes, length);
    l->length += length;
    return true;
}

void RSLinesAdd(RSLines *l, const char *bytes, size_t length, void (*line)(const char *, size_t, void *), void *context) {
    while (length > 0) {
        const char *end = memchr(bytes, '\n', length);
        size_t part = end ? (size_t)(end - bytes) : length;
        if (part > 0 && !l->skipping && !keep(l, bytes, part)) l->skipping = true;
        if (!end) return;
        size_t whole = l->length;
        if (whole > 0 && l->bytes[whole - 1] == '\r') whole--;
        if (!l->skipping && whole > 0) line(l->bytes, whole, context);
        l->length = 0;
        l->skipping = false;
        bytes = end + 1;
        length -= part + 1;
    }
}

void RSLinesFree(RSLines *l) {
    free(l->bytes);
    memset(l, 0, sizeof *l);
}

// State

// Without a JIT compiler the first start is slow; about 20 s are normal.
enum { kLaunchTicks = 75, kStartTicks = 45, kStopTicks = 6, kWakeTicks = 15 };

static unsigned ask(RSHostMachine *m) {
    m->asked = true;
    m->left = kStartTicks;
    return RSHostDoStart;
}

/// `clean`: whatever may still be open in there is closed, so that the next start begins from nothing.
static unsigned fail(RSHostMachine *m, bool clean) {
    m->state = RSHostFailed;
    m->asked = m->waking = false;
    m->left = 0;
    if (!clean) return 0;
    m->closing = true;
    return RSHostDoStop;
}

static unsigned overdue(RSHostMachine *m) {
    switch (m->state) {
        case RSHostStarting:
            if (m->closing) { m->closing = false; return ask(m); } // waited long enough for the end of the one before
            return fail(m, m->ready) | RSHostTimedOut;
        case RSHostRunning: return fail(m, true) | RSHostTimedOut;
        case RSHostStopping:
            m->state = RSHostOff;
            m->closing = false;
            return 0;
        default: return 0;
    }
}

unsigned RSHostStep(RSHostMachine *m, RSHostEvent event) {
    if (m->dead && event != RSHostWantStart && event != RSHostWantStop) return 0;
    switch (event) {
        case RSHostWantStart:
            if (m->state == RSHostStarting || m->state == RSHostRunning) return 0;
            if (m->dead) { m->state = RSHostFailed; return 0; }
            m->state = RSHostStarting;
            m->asked = false;
            if (m->closing) { m->left = kStopTicks; return 0; }
            if (m->ready) return ask(m);
            m->left = kLaunchTicks;
            if (m->launched) return 0;
            m->launched = true;
            return RSHostDoLaunch;

        case RSHostWantStop:
            if (m->state == RSHostRunning || (m->state == RSHostStarting && m->asked)) {
                m->state = RSHostStopping;
                m->asked = m->waking = false;
                m->closing = true;
                m->left = kStopTicks;
                return RSHostDoStop;
            }
            if (m->state == RSHostStarting && m->closing) { m->state = RSHostStopping; return 0; } // it was sent already
            if (m->state == RSHostStarting || m->state == RSHostFailed) { m->state = RSHostOff; m->left = 0; }
            return 0;

        case RSHostWantWake:
            if (m->state != RSHostRunning) return 0;
            m->waking = true;
            m->left = kWakeTicks;
            return RSHostDoWake;

        case RSHostSaysReady:
            m->ready = true;
            return m->state == RSHostStarting && !m->asked && !m->closing ? ask(m) : 0;

        case RSHostSaysRunning:
            // While something else is wanted, this is an answer that came too late.
            if (m->state != RSHostRunning && !(m->state == RSHostStarting && m->asked)) return 0;
            m->state = RSHostRunning;
            m->asked = m->waking = false;
            m->left = 0;
            return 0;

        case RSHostSaysStopped:
            if (m->closing) {
                m->closing = false;
                if (m->state == RSHostStopping) { m->state = RSHostOff; m->left = 0; }
                return m->state == RSHostStarting ? ask(m) : 0;
            }
            // Nobody asked for this: 'wake' had to close the room to open it again, or found none. Asking for a start once more
            // is right in both cases; it is answered with 'running' when the room is there already.
            if (m->state != RSHostRunning) return 0;
            m->state = RSHostStarting;
            m->waking = false;
            return ask(m);

        case RSHostSaysError:
            if (m->state == RSHostStarting && !m->closing) return fail(m, false);
            if (m->state != RSHostRunning) return 0;
            // An answer to 'wake': it is over. Out of the blue: ask first, for one mishap need not end the music for everybody.
            return m->waking ? fail(m, true) : RSHostStep(m, RSHostWantWake);

        case RSHostTick:
            return m->left > 0 && --m->left == 0 ? overdue(m) : 0;

        case RSHostEnded:
            m->dead = true;
            m->ready = m->asked = m->closing = m->waking = false;
            m->left = 0;
            m->state = m->state == RSHostOff || m->state == RSHostStopping ? RSHostOff : RSHostFailed;
            return 0;
    }
    return 0;
}
