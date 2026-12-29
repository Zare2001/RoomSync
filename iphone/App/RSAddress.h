// Pure C, so that it can be tested on any computer: addresses that people type or scan, and fingerprints.
#ifndef RS_ADDRESS_H
#define RS_ADDRESS_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define RS_HOST_MAX 256
#define RS_FINGERPRINT_LEN 64

typedef struct {
    char host[RS_HOST_MAX]; // "192.168.1.20" or "macbook.local", lower case
    uint16_t port;
} RSAddress;

/// A scanned code: only https, only a private IPv4 address or a .local name. A path is ignored.
bool RSAddressFromCode(const char *text, RSAddress *out);

/// Typed by a person: "192.168.1.20", "192.168.1.20:8443", "MacBook.local", "MacBook", "https://…". Without a port: 8443.
bool RSAddressFromTyping(const char *text, RSAddress *out);

/// Accepts upper case and the "AB:CD:…" notation; writes 64 lower case hex digits and a zero.
bool RSFingerprintNormalize(const char *text, size_t length, char out[RS_FINGERPRINT_LEN + 1]);

/// A personal hotspot is always 172.20.10.0/28, and the iPhone that shares it is .1. Given an own address (host byte order),
/// writes the 13 other places in it, the iPhone first. Returns how many; 0 when this is no hotspot.
int RSHotspotPeers(uint32_t own, uint32_t out[13]);

#ifdef __cplusplus
}
#endif
#endif
