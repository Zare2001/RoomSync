#include "RSAddress.h"
#include <string.h>

static const uint16_t kDefaultPort = 8443;

static char lower(char c) { return c >= 'A' && c <= 'Z' ? (char)(c + 32) : c; }
static bool isDigit(char c) { return c >= '0' && c <= '9'; }
static bool isSpace(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; }

/// Exactly four decimal numbers. No short, octal or hexadecimal forms: those mean different hosts to different programs.
static bool parseIPv4(const char *s, uint8_t ip[4]) {
    for (int i = 0; i < 4; i++) {
        if (!isDigit(*s)) return false;
        if (*s == '0' && isDigit(s[1])) return false;
        unsigned v = 0;
        for (int n = 0; isDigit(*s); s++, n++) {
            if (n == 3) return false;
            v = v * 10 + (unsigned)(*s - '0');
        }
        if (v > 255) return false;
        ip[i] = (uint8_t)v;
        if (i < 3 && *s++ != '.') return false;
    }
    return *s == 0;
}

static bool isPrivate(const uint8_t ip[4]) {
    return ip[0] == 10 || (ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] == 192 && ip[1] == 168)
        || (ip[0] == 169 && ip[1] == 254);
}

/// Can be another computer at all: not "this phone", not multicast.
static bool isUnicast(const uint8_t ip[4]) { return ip[0] != 0 && ip[0] != 127 && ip[0] < 224; }

static bool isName(const char *s) {
    size_t label = 0;
    for (;; s++) {
        if (*s == 0 || *s == '.') {
            if (label == 0 || label > 63 || s[-1] == '-') return false;
            if (*s == 0) return true;
            label = 0;
        } else {
            if (!((*s >= 'a' && *s <= 'z') || isDigit(*s) || (*s == '-' && label > 0))) return false;
            label++;
        }
    }
}

static bool endsWithLocal(const char *s) {
    size_t n = strlen(s);
    return n > 6 && strcmp(s + n - 6, ".local") == 0;
}

static bool parse(const char *text, bool typed, RSAddress *out) {
    if (!text || !out) return false;
    while (isSpace(*text)) text++;
    size_t length = strlen(text);
    while (length && isSpace(text[length - 1])) length--;
    if (length == 0 || length > 2048) return false;
    const char *p = text, *end = text + length;

    // The scheme.
    static const char https[] = "https://", http[] = "http://";
    size_t n = 0;
    bool plain = false;
    while (n < sizeof https - 1 && p + n < end && lower(p[n]) == https[n]) n++;
    if (n == sizeof https - 1) p += n;
    else {
        if (!typed) return false;
        n = 0;
        while (n < sizeof http - 1 && p + n < end && lower(p[n]) == http[n]) n++;
        if (n == sizeof http - 1) { p += n; plain = true; }
    }

    // The host, up to ':' or the path. Anything else ('@', '\', '[', '%', spaces, letters beyond ASCII) is refused below.
    size_t h = 0;
    for (; p < end && *p != ':' && *p != '/' && *p != '?' && *p != '#'; p++) {
        if (h >= RS_HOST_MAX - 8) return false; // room for ".local"
        out->host[h++] = lower(*p);
    }
    if (h && out->host[h - 1] == '.') h--;
    out->host[h] = 0;
    if (h == 0) return false;

    uint32_t port = 0;
    if (p < end && *p == ':') {
        const char *digits = ++p;
        for (; p < end && isDigit(*p); p++) {
            port = port * 10 + (uint32_t)(*p - '0');
            if (port > 65535) return false;
        }
        if (p == digits || port == 0) return false;
        if (p < end && *p != '/' && *p != '?' && *p != '#') return false;
    }
    // Port 8080 of the host only sends browsers on to the real one.
    if (port == 0 || (plain && port == 8080)) port = kDefaultPort;

    uint8_t ip[4];
    if (parseIPv4(out->host, ip)) {
        // Some universities give public addresses inside their own Wi-Fi. A person may type one; a code may not hold one.
        if (typed ? !isUnicast(ip) : !isPrivate(ip)) return false;
    } else {
        if (!isName(out->host)) return false;
        // All digits and dots, but not a correct IPv4 address: a typing mistake, not a name.
        const char *s = out->host;
        while (*s == '.' || isDigit(*s)) s++;
        if (*s == 0) return false;
        if (typed && !strchr(out->host, '.') && strcmp(out->host, "localhost") != 0) memcpy(out->host + h, ".local", 7);
        if (!endsWithLocal(out->host)) return false;
    }
    out->port = (uint16_t)port;
    return true;
}

bool RSAddressFromCode(const char *text, RSAddress *out) { return parse(text, false, out); }
bool RSAddressFromTyping(const char *text, RSAddress *out) { return parse(text, true, out); }

bool RSFingerprintNormalize(const char *text, size_t length, char out[RS_FINGERPRINT_LEN + 1]) {
    size_t n = 0;
    out[0] = 0;
    if (!text) return false;
    for (size_t i = 0; i < length; i++) {
        char c = lower(text[i]);
        if (c == ':' || isSpace(c)) continue;
        if (!isDigit(c) && !(c >= 'a' && c <= 'f')) { out[0] = 0; return false; }
        if (n == RS_FINGERPRINT_LEN) { out[0] = 0; return false; }
        out[n++] = c;
    }
    out[n] = 0;
    if (n != RS_FINGERPRINT_LEN) { out[0] = 0; return false; }
    return true;
}

int RSHotspotPeers(uint32_t own, uint32_t out[13]) {
    const uint32_t net = 0xac140a00; // 172.20.10.0
    if ((own & 0xfffffff0u) != net) return 0;
    uint32_t place = own & 15;
    if (place == 0 || place == 15) return 0;
    int n = 0;
    for (uint32_t i = 1; i < 15; i++) if (i != place) out[n++] = net + i;
    return n;
}
