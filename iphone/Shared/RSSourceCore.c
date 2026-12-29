#include "RSSourceCore.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <pthread/qos.h>
#endif

const uint16_t RSSourceFirstPort = 47811; // RSTunnelFirstPort
const int RSSourcePorts = 10;             // as many as the tunnel tries

#pragma mark Converting

bool RSSoundFormatIsUsable(const RSSoundFormat *f) {
    if (!(f->rate >= 8000 && f->rate <= 192000) || f->channels < 1 || f->channels > 32) return false;
    if (f->isFloat) return (f->bits == 32 && f->bytesPerSample == 4) || (f->bits == 64 && f->bytesPerSample == 8);
    return (f->bits == 16 && f->bytesPerSample == 2) || (f->bits == 24 && f->bytesPerSample == 3) || (f->bits == 32 && f->bytesPerSample == 4);
}

static inline int16_t fromFloat(double v) {
    v *= 32768;
    if (v >= 32767) return 32767;
    if (v <= -32768) return -32768;
    return v == v ? (int16_t)lrint(v) : 0;
}
static inline int16_t rounded(int32_t v) { return v >= 0x7fff8000 ? 32767 : (int16_t)((v + 0x8000) >> 16); }

static void convertChannel(const RSSoundFormat *f, const uint8_t *in, size_t stride, size_t frames, int16_t *out) {
    // `memcpy` because nobody promises that the samples are aligned.
    if (f->bytesPerSample == 2) {
        for (size_t i = 0; i < frames; i++, in += stride) {
            uint16_t v;
            memcpy(&v, in, 2);
            out[2 * i] = (int16_t)(f->bigEndian ? __builtin_bswap16(v) : v);
        }
    } else if (f->bytesPerSample == 3) {
        for (size_t i = 0; i < frames; i++, in += stride) {
            uint32_t v = f->bigEndian ? (uint32_t)in[0] << 24 | (uint32_t)in[1] << 16 | (uint32_t)in[2] << 8
                                      : (uint32_t)in[2] << 24 | (uint32_t)in[1] << 16 | (uint32_t)in[0] << 8;
            out[2 * i] = rounded((int32_t)v);
        }
    } else if (f->bytesPerSample == 4) {
        for (size_t i = 0; i < frames; i++, in += stride) {
            uint32_t v;
            memcpy(&v, in, 4);
            if (f->bigEndian) v = __builtin_bswap32(v);
            if (f->isFloat) {
                float x;
                memcpy(&x, &v, 4);
                out[2 * i] = fromFloat((double)x);
            } else out[2 * i] = rounded((int32_t)v);
        }
    } else {
        for (size_t i = 0; i < frames; i++, in += stride) {
            uint64_t v;
            double x;
            memcpy(&v, in, 8);
            if (f->bigEndian) v = __builtin_bswap64(v);
            memcpy(&x, &v, 8);
            out[2 * i] = fromFloat(x);
        }
    }
}

void RSConvert(const RSSoundFormat *f, const void *const *planes, size_t frames, int16_t *out) {
    size_t size = (size_t)f->bytesPerSample;
    if (f->channels < 2) {
        convertChannel(f, planes[0], size, frames, out);
        for (size_t i = 0; i < frames; i++) out[2 * i + 1] = out[2 * i];
        return;
    }
    size_t stride = f->planar ? size : size * (size_t)f->channels;
    convertChannel(f, planes[0], stride, frames, out);
    convertChannel(f, f->planar ? planes[1] : (const uint8_t *)planes[0] + size, stride, frames, out + 1);
}

const char *RSLayOut(const RSSoundDescription *d, const RSSoundBuffer *b, int count, size_t samples, RSSoundFormat *f, const void *planes[2], size_t *frames) {
    if (count < 1 || !b[0].data || !b[0].bytes) return "no bytes";
    bool planar = count > 1, inARow = !planar && d->split && d->channels > 1;
    if (planar && (!b[1].data || !b[1].bytes)) return "no bytes for the second channel";
    uint32_t channels = planar ? (uint32_t)count : inARow || !b[0].channels ? d->channels : b[0].channels;
    if (channels < 1) channels = 1;
    uint32_t across = planar || d->split ? 1 : d->channels ? d->channels : channels;
    uint32_t size = d->bytesPerFrame ? d->bytesPerFrame / across : d->bits / 8;
    *f = (RSSoundFormat){.rate = d->rate, .channels = (int)channels, .bits = (int)(d->bits ? d->bits : size * 8), .bytesPerSample = (int)size,
                         .isFloat = d->isFloat, .bigEndian = d->bigEndian, .planar = planar || inARow};
    if (!RSSoundFormatIsUsable(f)) return "a kind of sound this cannot read";
    size_t bytes = inARow ? b[0].bytes / channels : b[0].bytes;
    if (planar && b[1].bytes < bytes) bytes = b[1].bytes;
    size_t n = bytes / (size * (f->planar ? 1 : channels));
    if (samples && samples < n && !inARow) n = samples;
    if (!n) return "less than one sample";
    planes[0] = b[0].data;
    planes[1] = planar ? b[1].data : inARow ? (const uint8_t *)b[0].data + bytes : NULL;
    // In a row: the second channel starts after all of the first, but only as many as are said are sound.
    *frames = samples && samples < n ? samples : n;
    return NULL;
}

#pragma mark Numbering

static const double kSeamless = 0.002;  // seconds a stamp may be off without meaning anything
static const double kFollow = 1.0 / 64; // of what it is off, taken over with every buffer: covers two clocks that drift apart
static const double kClear = 0.008;     // seconds; less is never believed at once, however small the buffers are
static const int kConvinced = 3;        // stamps in a row, after which a small deviation counts as real

int64_t RSNumber(RSNumbering *n, double rate, double seconds, size_t frames) {
    if (!n->started || n->rate != rate) {
        // Another rate: the server starts a new stream by itself. The numbers simply go on.
        if (!isfinite(seconds)) seconds = 0;
        n->started = true;
        n->rate = rate;
        n->base = seconds - (double)n->next / rate;
        n->odd = 0;
    } else if (isfinite(seconds)) {
        double off = (seconds - n->base) * rate - (double)n->next; // samples; positive = something is missing
        double size = fabs(off);
        if (size <= kSeamless * rate) {
            n->base += off / rate * kFollow;
            n->odd = 0;
        } else {
            // Lost sound is missing by whole buffers and is believed at once. Less than that is more likely a stamp that
            // came out wrong: believing it would tear a hole, and the next stamp would then point back into the past.
            bool clear = off > fmax(0.75 * (double)frames, kClear * rate);
            int side = off > 0 ? 1 : -1;
            if (!clear) {
                if (n->odd * side <= 0) { n->odd = 0; n->oddLeast = size; }
                n->odd += side;
                n->oddLeast = fmin(n->oddLeast, size);
            }
            if (clear) {
                n->next += llrint(off);
                n->base = seconds - (double)n->next / rate;
                n->odd = 0;
            } else if (abs(n->odd) >= kConvinced) {
                if (side > 0) n->next += llrint(n->oddLeast);
                else n->base -= n->oddLeast / rate; // numbers never go back: from here on the line belongs to earlier stamps
                n->odd = 0;
            }
        }
    }
    int64_t first = n->next;
    n->next += (int64_t)frames;
    return first;
}

#pragma mark Core

enum { kSlots = 96 }; // about 2 seconds of sound. Older than that, it is of no use to anybody.
static const double kKnock = 0.5;    // seconds to open a connection inside the phone
static const double kGreeting = 5;   // the tunnel first has to reach the host
static const double kHeartbeat = 21; // the server pings every 7 seconds

typedef struct { uint16_t length; uint8_t bytes[RSFrameBytes]; } Slot;
enum { kTexts = 4 };
typedef struct { size_t length; char bytes[RSMaxText]; } Text;

struct RSCore {
    RSCoreHooks hooks;
    uint16_t firstPort;
    int ports, luckyPort; // the one that worked last
    double patience;
    pthread_t thread;
    int wake[2];

    pthread_mutex_t lock; // of everything down to `counts`
    bool stop, open;      // open: the server wants the sound
    Slot *slots;
    int head, waiting;
    Text texts[kTexts]; // the oldest first
    int textCount;
    RSCoreCounts counts;

    // Of the thread that brings the sound
    RSNumbering numbering;
    int16_t pending[2 * RSMaxFrames];
    size_t pendingFrames;
    int64_t pendingFirst;
    double pendingRate;

    // Of the core's own thread
    int fd;
    uint8_t out[16 + RSFrameBytes + 8 + RSMaxText + 512]; // a frame, a text and an answer to a ping
    size_t outLength, outDone;
    uint8_t in[8192];
    size_t inLength;
    uint64_t skip;       // bytes of a message that is too long to care about
    double heard;
    bool accepted, over; // accepted: "sourceOk" on this connection
    RSCoreState told;
    bool toldAnything;
    uint32_t random;
    char *lastStop;
    size_t lastStopLength;
};

static double now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}

static void nudge(RSCore *c) {
    ssize_t n = write(c->wake[1], "", 1); // a full pipe is as good as a nudge
    (void)n;
}

#pragma mark The side of the sound

static void put16(uint8_t *p, uint16_t v) { memcpy(p, &v, 2); } // every iPhone is little endian
static void put32(uint8_t *p, uint32_t v) { memcpy(p, &v, 4); }

static void emitPending(RSCore *c) {
    size_t n = c->pendingFrames;
    c->pendingFrames = 0;
    if (!n) return;
    int peak = 0;
    for (size_t i = 0; i < 2 * n; i++) if (abs(c->pending[i]) > peak) peak = abs(c->pending[i]);
    pthread_mutex_lock(&c->lock);
    if (peak > c->counts.peak) c->counts.peak = peak;
    bool open = c->open;
    if (!open) c->counts.early++;
    if (open) {
        if (c->waiting == kSlots) {
            c->head = (c->head + 1) % kSlots;
            c->waiting--;
            c->counts.dropped++;
        }
        Slot *s = &c->slots[(c->head + c->waiting++) % kSlots];
        double first = (double)c->pendingFirst;
        s->length = (uint16_t)(RSHeaderBytes + 4 * n);
        memset(s->bytes, 0, RSHeaderBytes);
        s->bytes[0] = 2;
        s->bytes[1] = 2;
        put16(s->bytes + 2, (uint16_t)n);
        memcpy(s->bytes + 8, &first, 8);
        put32(s->bytes + 16, (uint32_t)lrint(c->pendingRate));
        memcpy(s->bytes + RSHeaderBytes, c->pending, 4 * n);
    }
    pthread_mutex_unlock(&c->lock);
    if (open) nudge(c);
}

bool RSCorePush(RSCore *c, const RSSoundFormat *format, const void *const *planes, size_t frames, double seconds) {
    if (!RSSoundFormatIsUsable(format)) return false;
    if (!frames) return true;
    int64_t first = RSNumber(&c->numbering, format->rate, seconds, frames);
    if (c->pendingFrames && (format->rate != c->pendingRate || first != c->pendingFirst + (int64_t)c->pendingFrames)) emitPending(c);
    size_t chunk = (size_t)lrint(format->rate / 50); // 20 ms
    if (chunk > RSMaxFrames) chunk = RSMaxFrames;
    size_t frameBytes = (size_t)format->bytesPerSample * (size_t)(format->planar ? 1 : format->channels);
    int used = format->planar && format->channels > 1 ? 2 : 1;
    for (size_t done = 0; done < frames;) {
        if (!c->pendingFrames) {
            c->pendingFirst = first + (int64_t)done;
            c->pendingRate = format->rate;
        }
        size_t n = frames - done, room = chunk - c->pendingFrames;
        if (n > room) n = room;
        const void *at[2] = {(const uint8_t *)planes[0] + done * frameBytes, used > 1 ? (const uint8_t *)planes[1] + done * frameBytes : NULL};
        RSConvert(format, at, n, c->pending + 2 * c->pendingFrames);
        c->pendingFrames += n;
        done += n;
        if (c->pendingFrames == chunk) emitPending(c);
    }
    return true;
}

#pragma mark The side of the network

static void tell(RSCore *c, RSCoreState state) {
    if (c->toldAnything && c->told == state) return;
    c->toldAnything = true;
    c->told = state;
    if (c->hooks.state) c->hooks.state(c->hooks.context, state, state == RSCoreSending ? NULL : c->lastStop, state == RSCoreSending ? 0 : c->lastStopLength);
}

static bool stopping(RSCore *c) {
    pthread_mutex_lock(&c->lock);
    bool stop = c->stop;
    pthread_mutex_unlock(&c->lock);
    return stop;
}

/// The sound is welcome from now on, or no longer. What had been waiting is too old by the time there is a connection again.
static void setOpen(RSCore *c, bool open) {
    pthread_mutex_lock(&c->lock);
    c->open = open;
    c->head = c->waiting = 0;
    if (open) c->counts.connections++;
    pthread_mutex_unlock(&c->lock);
}

/// Waits for the socket and for a nudge. Returns the events of the socket; 0 also when it was only a nudge or time is up.
static short waitFor(RSCore *c, short events, double until) {
    double left = until - now();
    if (left < 0) left = 0;
    struct pollfd p[2] = {{.fd = c->fd, .events = events}, {.fd = c->wake[0], .events = POLLIN}};
    int n = poll(p, 2, (int)ceil(left * 1000));
    if (n <= 0) return 0;
    if (p[1].revents) {
        char junk[64];
        while (read(c->wake[0], junk, sizeof junk) > 0) {}
    }
    return p[0].revents;
}

/// Pauses, unless it has to stop.
static void rest(RSCore *c, double seconds) {
    for (double until = now() + seconds; now() < until && !stopping(c);) waitFor(c, 0, until);
}

static bool wouldWait(void) { return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR; }

static bool knock(RSCore *c, int port) {
    c->fd = socket(AF_INET, SOCK_STREAM, 0);
    if (c->fd < 0) return false;
    int one = 1, small = 32 * 1024; // so that late sound waits here, where it can be dropped, and not in the system
    setsockopt(c->fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    setsockopt(c->fd, SOL_SOCKET, SO_SNDBUF, &small, sizeof small);
#ifdef SO_NOSIGPIPE
    setsockopt(c->fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    fcntl(c->fd, F_SETFD, FD_CLOEXEC);
    fcntl(c->fd, F_SETFL, O_NONBLOCK);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons((uint16_t)port), .sin_addr = {htonl(INADDR_LOOPBACK)}};
    if (connect(c->fd, (struct sockaddr *)&a, sizeof a) == 0) return true;
    if (errno != EINPROGRESS) return false;
    for (double until = now() + kKnock; now() < until && !stopping(c);) {
        if (!waitFor(c, POLLOUT, until)) continue;
        int error = 0;
        socklen_t size = sizeof error;
        return getsockopt(c->fd, SOL_SOCKET, SO_ERROR, &error, &size) == 0 && error == 0;
    }
    return false;
}

static void hangUp(RSCore *c) {
    if (c->fd >= 0) close(c->fd);
    c->fd = -1;
    c->outLength = c->outDone = c->inLength = 0;
    c->skip = 0;
    c->accepted = false;
}

/// Sends what is in `out`. False: the connection is gone.
static bool flush(RSCore *c) {
#ifdef MSG_NOSIGNAL
    const int flags = MSG_NOSIGNAL;
#else
    const int flags = 0;
#endif
    while (c->outDone < c->outLength) {
        ssize_t n = send(c->fd, c->out + c->outDone, c->outLength - c->outDone, flags);
        if (n < 0) return wouldWait();
        c->outDone += (size_t)n;
    }
    c->outDone = c->outLength = 0;
    return true;
}

/// Adds one message to `out`. Clients have to mask what they send; it protects old proxies, of which there are none here.
static bool addMessage(RSCore *c, int opcode, const void *bytes, size_t length) {
    size_t head = length < 126 ? 6 : 8;
    if (c->outLength + head + length > sizeof c->out || length > 65535) return false;
    uint8_t *p = c->out + c->outLength;
    *p++ = (uint8_t)(0x80 | opcode);
    if (length < 126) *p++ = (uint8_t)(0x80 | length);
    else {
        *p++ = 0x80 | 126;
        *p++ = (uint8_t)(length >> 8);
        *p++ = (uint8_t)length;
    }
    c->random ^= c->random << 13;
    c->random ^= c->random >> 17;
    c->random ^= c->random << 5;
    uint8_t mask[4];
    memcpy(mask, &c->random, 4);
    memcpy(p, mask, 4);
    p += 4;
    const uint8_t *from = bytes;
    for (size_t i = 0; i < length; i++) p[i] = from[i] ^ mask[i & 3];
    c->outLength += head + length;
    return true;
}

/// Reads what has arrived. False: the connection is gone.
static bool fill(RSCore *c) {
    while (c->inLength < sizeof c->in) {
        ssize_t n = recv(c->fd, c->in + c->inLength, sizeof c->in - c->inLength, 0);
        if (n == 0) return false;
        if (n < 0) return wouldWait();
        c->inLength += (size_t)n;
        c->heard = now();
    }
    return true;
}

static void drop(RSCore *c, size_t n) {
    c->inLength -= n;
    memmove(c->in, c->in + n, c->inLength);
}

static bool greet(RSCore *c, int port) {
    uint8_t raw[16];
    for (int i = 0; i < 16; i++) { c->random = c->random * 1664525u + 1013904223u; raw[i] = (uint8_t)(c->random >> 24); }
    static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    char key[25];
    for (int i = 0, k = 0; i < 16; i += 3) {
        uint32_t v = (uint32_t)raw[i] << 16 | (i + 1 < 16 ? (uint32_t)raw[i + 1] << 8 : 0) | (i + 2 < 16 ? (uint32_t)raw[i + 2] : 0);
        for (int shift = 18; shift >= 0; shift -= 6) key[k++] = digits[v >> shift & 63];
    }
    memcpy(key + 22, "==", 3);
    int n = snprintf((char *)c->out, sizeof c->out, "GET /ws HTTP/1.1\r\nHost: localhost:%d\r\nOrigin: http://localhost:%d\r\n"
                     "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n", port, port, key);
    c->outLength = (size_t)n;
    c->outDone = 0;
    for (double until = now() + kGreeting; now() < until && !stopping(c);) {
        if (!flush(c)) return false;
        waitFor(c, c->outLength ? POLLIN | POLLOUT : POLLIN, until);
        bool alive = fill(c);
        char *end = NULL;
        for (size_t i = 0; i + 4 <= c->inLength && !end; i++) if (!memcmp(c->in + i, "\r\n\r\n", 4)) end = (char *)c->in + i;
        if (end) {
            bool good = c->inLength > 12 && !memcmp(c->in, "HTTP/1.1 101", 12);
            drop(c, (size_t)(end + 4 - (char *)c->in));
            return good;
        }
        if (!alive || c->inLength == sizeof c->in) return false;
    }
    return false;
}

static void remember(RSCore *c, const char *text, size_t length) {
    char *copy = malloc(length + 1);
    if (!copy) return;
    memcpy(copy, text, length);
    copy[length] = 0;
    free(c->lastStop);
    c->lastStop = copy;
    c->lastStopLength = length;
}

/// Works off the messages that have arrived completely. False: this connection is done with.
static bool readMessages(RSCore *c) {
    for (;;) {
        if (c->skip) {
            size_t n = c->skip < c->inLength ? (size_t)c->skip : c->inLength;
            drop(c, n);
            c->skip -= n;
            if (c->skip) return true;
        }
        if (c->inLength < 2) return true;
        const uint8_t *p = c->in;
        int opcode = p[0] & 15;
        size_t head = 2;
        uint64_t length = p[1] & 127;
        if (p[1] & 128) return false; // a server never masks
        if (length == 126) {
            if (c->inLength < (head = 4)) return true;
            length = (uint64_t)p[2] << 8 | p[3];
        } else if (length == 127) {
            if (c->inLength < (head = 10)) return true;
            length = 0;
            for (int i = 2; i < 10; i++) length = length << 8 | p[i];
        }
        if (length > sizeof c->in - head) { // nothing that concerns a source is that long
            drop(c, head);
            c->skip = length;
            continue;
        }
        if (c->inLength < head + length) return true;
        const char *body = (const char *)p + head;
        size_t size = (size_t)length;
        if (opcode == 8) return false;
        if (opcode == 9) addMessage(c, 10, body, size); // no room: then the next ping gets its answer
        if (opcode == 1 && c->hooks.text) {
            RSTextKind kind = c->hooks.text(c->hooks.context, body, size);
            if (kind == RSTextOk && !c->accepted) {
                c->accepted = true;
                free(c->lastStop);
                c->lastStop = NULL;
                c->lastStopLength = 0;
                setOpen(c, true);
                tell(c, RSCoreSending);
            } else if (kind == RSTextStop) {
                remember(c, body, size);
                // Before "ok" it means that the page of this iPhone is not in the room (yet, or again): worth another try.
                if (c->accepted) { c->over = true; tell(c, RSCoreRefused); }
                return false;
            }
        }
        drop(c, head + size);
    }
}

/// One connection, from "hello" to the end.
static void converse(RSCore *c) {
    static const char hello[] = "{\"t\":\"source\",\"name\":\"iPhone\"}";
    addMessage(c, 1, hello, sizeof hello - 1);
    c->heard = now();
    double answerBy = now() + kGreeting;
    for (;;) {
        if (!readMessages(c)) return;
        if (!c->outLength && c->accepted) {
            uint8_t frame[RSFrameBytes];
            size_t length = 0;
            Text text = {.length = 0};
            pthread_mutex_lock(&c->lock);
            if (c->textCount) {
                text = c->texts[0];
                memmove(c->texts, c->texts + 1, (size_t)--c->textCount * sizeof *c->texts);
            }
            if (c->waiting) {
                Slot *s = &c->slots[c->head];
                length = s->length;
                memcpy(frame, s->bytes, length);
                c->head = (c->head + 1) % kSlots;
                c->waiting--;
                c->counts.sent++;
            }
            pthread_mutex_unlock(&c->lock);
            if (text.length) addMessage(c, 1, text.bytes, text.length);
            if (length) addMessage(c, 2, frame, length);
        }
        if (stopping(c)) {
            static const uint8_t bye[] = {1000 >> 8, 1000 & 255};
            addMessage(c, 8, bye, sizeof bye);
            for (double until = now() + 0.2; flush(c) && c->outLength && now() < until;) waitFor(c, POLLOUT, until);
            return;
        }
        bool more = c->outLength > 0;
        if (!flush(c)) return;
        if (more && !c->outLength) { // it went through at once: perhaps there is more, but listen in between
            if (!fill(c)) { readMessages(c); return; }
            continue;
        }
        double until = c->heard + kHeartbeat;
        if (!c->accepted && answerBy < until) until = answerBy;
        if (now() >= until) return;
        waitFor(c, c->outLength ? POLLIN | POLLOUT : POLLIN, until);
        if (!fill(c)) { readMessages(c); return; } // the reason may have come just before the end
    }
}

static void *run(void *context) {
    RSCore *c = context;
#ifdef __APPLE__
    pthread_setname_np("RoomSync source");
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#endif
    double since = now(); // without a server that takes the sound
    tell(c, RSCoreConnecting);
    while (!stopping(c) && !c->over) {
        // The port of last time first, then the others.
        for (int i = -1; i < c->ports && !stopping(c); i++) {
            int port = i < 0 ? c->luckyPort : c->firstPort + i;
            if (!port || (i >= 0 && port == c->luckyPort)) continue;
            bool talked = false;
            if (knock(c, port) && greet(c, port)) {
                c->luckyPort = port;
                converse(c);
                talked = true;
            }
            if (c->accepted) {
                since = now();
                setOpen(c, false);
            }
            hangUp(c);
            if (talked) break;
        }
        if (stopping(c) || c->over) break;
        tell(c, RSCoreConnecting);
        if (now() - since >= c->patience) { tell(c, RSCoreLost); break; }
        rest(c, 0.4);
    }
    hangUp(c);
    return NULL;
}

RSCore *RSCoreStart(RSCoreHooks hooks, uint16_t firstPort, int ports, double patience) {
    RSCore *c = calloc(1, sizeof *c);
    if (!c) return NULL;
    c->hooks = hooks;
    c->firstPort = firstPort;
    c->ports = ports;
    c->patience = patience;
    c->fd = -1;
    c->random = ((uint32_t)(uintptr_t)c >> 4 ^ (uint32_t)(now() * 1e6)) | 1;
    c->slots = calloc(kSlots, sizeof *c->slots);
    if (!c->slots || pipe(c->wake)) { free(c->slots); free(c); return NULL; }
    for (int i = 0; i < 2; i++) {
        fcntl(c->wake[i], F_SETFL, O_NONBLOCK);
        fcntl(c->wake[i], F_SETFD, FD_CLOEXEC);
    }
    pthread_mutex_init(&c->lock, NULL);
    if (pthread_create(&c->thread, NULL, run, c)) {
        close(c->wake[0]);
        close(c->wake[1]);
        pthread_mutex_destroy(&c->lock);
        free(c->slots);
        free(c);
        return NULL;
    }
    return c;
}

void RSCoreStop(RSCore *c) {
    if (!c) return;
    pthread_mutex_lock(&c->lock);
    c->stop = true;
    pthread_mutex_unlock(&c->lock);
    nudge(c);
    pthread_join(c->thread, NULL);
    close(c->wake[0]);
    close(c->wake[1]);
    pthread_mutex_destroy(&c->lock);
    free(c->lastStop);
    free(c->slots);
    free(c);
}

bool RSCoreSay(RSCore *c, const char *text, size_t length) {
    if (!length || length > RSMaxText) return false;
    pthread_mutex_lock(&c->lock);
    if (c->textCount == kTexts) memmove(c->texts, c->texts + 1, (size_t)--c->textCount * sizeof *c->texts);
    Text *t = &c->texts[c->textCount++];
    t->length = length;
    memcpy(t->bytes, text, length);
    pthread_mutex_unlock(&c->lock);
    nudge(c);
    return true;
}

RSCoreCounts RSCoreCount(RSCore *c) {
    pthread_mutex_lock(&c->lock);
    RSCoreCounts counts = c->counts;
    counts.waiting = c->waiting;
    counts.open = c->open;
    c->counts.peak = 0;
    pthread_mutex_unlock(&c->lock);
    return counts;
}
