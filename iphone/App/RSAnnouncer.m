#import "RSAnnouncer.h"
#import "RSLog.h"
#import <arpa/inet.h>
#import <dns_sd.h>

// DNSServiceRegister and not NSNetService (on its way out) or nw_listener (wants to own the port, which is Node's).
// It is told to use the main queue and is only released there, so no callback can come after that.

@implementation RSAnnouncer {
    DNSServiceRef _service;
    int _run; // retries for older announcements are ignored
    NSString *_wanted, *_fingerprint;
    uint16_t _port;
    int _denials;
}

- (void)dealloc {
    DNSServiceRef service = _service;
    if (!service) return;
    if (NSThread.isMainThread) DNSServiceRefDeallocate(service);
    else dispatch_sync(dispatch_get_main_queue(), ^{ DNSServiceRefDeallocate(service); });
}

- (BOOL)denied { return _denials > 1; } // the first may only be iOS's question that is still on the screen

- (void)announce:(NSString *)name port:(uint16_t)port fingerprint:(NSString *)fingerprint anew:(BOOL)anew {
    if (!anew && _wanted && [_wanted isEqualToString:name] && _port == port && [_fingerprint isEqualToString:fingerprint]) return;
    _wanted = [name copy];
    _port = port;
    _fingerprint = [fingerprint copy];
    [self announce];
}

- (void)stop {
    [self drop];
    _wanted = nil;
    _denials = 0;
}

- (void)drop {
    ++_run;
    if (_service) DNSServiceRefDeallocate(_service);
    _service = NULL;
    _name = nil;
}

static void DNSSD_API registered(DNSServiceRef service, DNSServiceFlags flags, DNSServiceErrorType error, const char *name,
                                 const char *type, const char *domain, void *context) {
    (void)type; (void)domain;
    RSAnnouncer *me = (__bridge RSAnnouncer *)context;
    if (me->_service != service) return;
    if (error != kDNSServiceErr_NoError) { [me failed:error]; return; }
    if (!(flags & kDNSServiceFlagsAdd)) return; // about to come back under another name
    me->_denials = 0;
    me->_name = name ? [NSString stringWithUTF8String:name] : nil;
    RSLog("The room is announced");
    if (me->_onChange) me->_onChange();
}

- (void)announce {
    [self drop];
    TXTRecordRef text;
    TXTRecordCreate(&text, 0, NULL);
    const char *fingerprint = _fingerprint.UTF8String;
    DNSServiceErrorType error = TXTRecordSetValue(&text, "v", 1, "1");
    if (!error) error = TXTRecordSetValue(&text, "fp", (uint8_t)strlen(fingerprint), fingerprint);
    // Beyond the contract, others ignore it: lets the list show an iPhone instead of a laptop.
    if (!error) error = TXTRecordSetValue(&text, "kind", 5, "phone");
    // No flags: when another device has the name already, iOS picks "iPhone (2)" and says so in the callback.
    if (!error) error = DNSServiceRegister(&_service, 0, kDNSServiceInterfaceIndexAny, _wanted.UTF8String, "_roomsync._tcp", "local.", NULL,
                                           htons(_port), TXTRecordGetLength(&text), TXTRecordGetBytesPtr(&text), registered, (__bridge void *)self);
    TXTRecordDeallocate(&text);
    if (error) { _service = NULL; [self failed:error]; return; }
    error = DNSServiceSetDispatchQueue(_service, dispatch_get_main_queue());
    if (error) [self failed:error];
}

- (void)failed:(DNSServiceErrorType)error {
    RSLogError("Announcing: error %d", (int)error);
    [self drop];
    if (error == kDNSServiceErr_PolicyDenied) _denials++;
    if (_onChange) _onChange();
    // The person may allow it later; iOS's own service may have been started anew.
    int run = _run;
    __weak RSAnnouncer *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        RSAnnouncer *me = weakSelf;
        if (me && run == me->_run && me->_wanted) [me announce];
    });
}
@end
