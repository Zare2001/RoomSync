// Read it on the Mac: Console app, choose the iPhone, search for "roomsync".
#import <os/log.h>

static inline os_log_t RSLogObject(void) {
    static os_log_t log;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ log = os_log_create("roomsync", "app"); });
    return log;
}
#define RSLog(format, ...) os_log(RSLogObject(), format, ##__VA_ARGS__)
#define RSLogError(format, ...) os_log_error(RSLogObject(), format, ##__VA_ARGS__)
