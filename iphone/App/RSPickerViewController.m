#import "RSPickerViewController.h"
#import "RSQRViewController.h"
#import "RSAddress.h"
#import "RSHost.h"
#import "RSTheme.h"
#import "RSLog.h"

void RSDescribeProblem(RSProblem problem, RSRoom *host, NSString **title, NSString **text) {
    NSString *device = UIDevice.currentDevice.model, *room = host.name;
    switch (problem) {
        case RSProblemRefused:
            *title = @"RoomSync is not running there";
            *text = [NSString stringWithFormat:host.phone ? @"“%@” answers, but it is not the host any more. Open RoomSync on it and tap “Host on this iPhone”, then try again."
                : @"“%@” answers, but RoomSync is not open on it. Double-click start.command on the MacBook, then try again.", room];
            break;
        case RSProblemLocalNetwork:
            *title = @"Local Network is off";
            *text = [NSString stringWithFormat:@"%@ does not let RoomSync reach “%@”. In Settings, turn on Local Network for RoomSync.", device, room];
            break;
        case RSProblemIdentity:
            *title = @"The identity of this host changed";
            *text = [NSString stringWithFormat:@"“%@” shows another certificate than expected. Restart RoomSync on it, then try again.", room];
            break;
        case RSProblemNotSecure:
            *title = @"This is not RoomSync";
            *text = [NSString stringWithFormat:@"Something answers at “%@”, but it is not RoomSync. Check the address.", room];
            break;
        default:
            *title = [NSString stringWithFormat:@"Cannot reach “%@”", room];
            *text = [NSString stringWithFormat:host.phone ? @"Is RoomSync still open on it, and is this %@ in the same Wi-Fi? Some guest networks keep devices apart."
                : @"Is the MacBook awake, is RoomSync open on it, and is this %@ in the same Wi-Fi? Some guest networks keep devices apart.", device];
            break;
    }
}

UIAlertController *RSIdentityQuestion(NSString *room, void (^answer)(BOOL)) {
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"The identity of this host changed"
        message:[NSString stringWithFormat:@"“%@” shows another certificate than last time. That is normal when it was in another network or RoomSync was installed again. If you did not expect it, do not connect.", room]
        preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"Do not connect" style:UIAlertActionStyleCancel handler:^(UIAlertAction *a) { (void)a; answer(NO); }]];
    [alert addAction:[UIAlertAction actionWithTitle:@"It is the right one" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) { (void)a; answer(YES); }]];
    return alert;
}

@implementation RSPickerViewController {
    RSRoomFinder *_finder;
    void (^_connected)(RSRoom *, RSTunnel *);
    BOOL _auto;             // may still connect by itself
    BOOL _hintDue;

    RSMarkView *_mark;
    UILabel *_status, *_hintText;
    UIStackView *_rooms;
    UIView *_hint;
    NSString *_shown;       // what the room buttons stand for, so that they are only rebuilt when that changes
    UIStackView *_host;     // the choice to be the host
    NSString *_hostShown;
    BOOL _looked;           // the search has had its time

    RSMessageView *_overlay;
    RSTunnel *_tunnel;      // while connecting
    RSTunnel *_quiet;       // looks whether the last address is there, without a word
    int _run;               // answers for older attempts are ignored
    BOOL _hosting;          // on the way to be the host; the overlay says so
}

- (instancetype)initWithFinder:(RSRoomFinder *)finder autoConnect:(BOOL)autoConnect connected:(void (^)(RSRoom *, RSTunnel *))connected {
    if ((self = [super initWithNibName:nil bundle:nil])) {
        _finder = finder;
        _auto = autoConnect;
        _connected = [connected copy];
    }
    return self;
}

- (void)dealloc {
    [_tunnel close];
    [_quiet close];
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.rsBackground;
    __weak RSPickerViewController *weakSelf = self;

    _mark = [RSMarkView new];
    _mark.alive = YES;
    UILabel *title = RSLabel(@"RoomSync", [UIFont rsDisplay:36 weight:UIFontWeightBold style:UIFontTextStyleLargeTitle], UIColor.rsText);
    title.accessibilityTraits |= UIAccessibilityTraitHeader;
    _status = RSLabel(nil, [UIFont preferredFontForTextStyle:UIFontTextStyleBody], UIColor.rsMuted);
    _rooms = RSStack(@[], 12);
    _host = RSStack(@[], 8);

    _hintText = RSLabel(nil, [UIFont preferredFontForTextStyle:UIFontTextStyleSubheadline], UIColor.rsText);
    _hintText.textAlignment = NSTextAlignmentNatural;
    UIStackView *hint = RSStack(@[_hintText, RSButton(@"Open Settings", nil, @"gear", RSButtonText, ^{ RSOpenSettings(); })], 6);
    hint.layoutMarginsRelativeArrangement = YES;
    hint.directionalLayoutMargins = NSDirectionalEdgeInsetsMake(18, 18, 8, 18);
    hint.backgroundColor = UIColor.rsPanel;
    hint.layer.cornerRadius = 22;
    _hint = hint;

    UIButton *scan = RSButton(@"Scan the QR code", nil, @"qrcode.viewfinder", RSButtonQuiet, ^{ [weakSelf scan]; });
    scan.accessibilityHint = @"The code is on the RoomSync page of the MacBook, under Add device";
    UIButton *type = RSButton(@"Type the address", nil, @"keyboard", RSButtonText, ^{ [weakSelf typeAddress:nil wrong:NO]; });
    UIStackView *other = RSStack(@[scan, type], 6);

    UIStackView *all = RSStack(@[_mark, title, _status, _rooms, _host, _hint, other], 14);
    [all setCustomSpacing:4 afterView:title];
    [all setCustomSpacing:28 afterView:_status];
    [all setCustomSpacing:24 afterView:_rooms];
    [all setCustomSpacing:22 afterView:_host];
    [all setCustomSpacing:22 afterView:_hint];
    RSCentre(all, self.view);

    _overlay = [RSMessageView new];
    _overlay.frame = self.view.bounds;
    _overlay.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    _overlay.hidden = YES;
    [self.view addSubview:_overlay];

    _finder.onChange = ^{
        RSPickerViewController *me = weakSelf;
        if (!me) return;
        me->_looked = YES;
        [me update];
    };
    [self update];
    [self waitForHint];
    if (_auto && RSHost.hostedLast) [self hostByItself:YES];
}

- (void)waitForHint {
    __weak RSPickerViewController *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 6 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        RSPickerViewController *me = weakSelf;
        if (!me) return;
        me->_hintDue = YES;
        [me update];
    });
}

- (void)enterForeground {
    [self update];
    if (!_tunnel) [self tryLastAddress];
}

#pragma mark List

- (void)update {
    if (!self.viewLoaded) return;
    NSArray<RSRoom *> *found = _finder.rooms;
    NSMutableArray<RSRoom *> *all = [found mutableCopy];
    RSRoom *address = [RSTrustStore lastAddress];
    if (address) {
        NSString *pin = [RSTrustStore fingerprintForRoom:address];
        for (RSRoom *room in found) if ((pin && [room.fingerprint isEqualToString:pin]) || [room.key isEqualToString:address.key]) { address = nil; break; }
        if (address) [all addObject:address];
    }

    NSMutableString *now = [NSMutableString string];
    for (RSRoom *room in all) [now appendFormat:@"%@|%d|%@\n", room.key, [RSTrustStore isLastRoom:room], room.fingerprint];
    if (![now isEqualToString:_shown]) {
        BOOL more = _shown != nil && all.count > _rooms.arrangedSubviews.count;
        _shown = [now copy];
        for (UIView *old in _rooms.arrangedSubviews) [old removeFromSuperview];
        __weak RSPickerViewController *weakSelf = self;
        for (RSRoom *room in all) {
            BOOL last = [RSTrustStore isLastRoom:room];
            NSString *below = room.hotspot ? (last ? @"Used last time" : @"On this hotspot") : !room.found ? @"Used last time. Tap to try it again." : last ? @"Used last time" : @"In your Wi-Fi";
            UIButton *button = RSButton(room.name, below, room.phone ? @"iphone" : @"laptopcomputer", RSButtonRoom, ^{ [weakSelf connectTo:room byItself:NO]; });
            button.accessibilityLabel = [NSString stringWithFormat:@"Join %@", room.name];
            button.accessibilityHint = below;
            [_rooms addArrangedSubview:button];
        }
        _rooms.hidden = all.count == 0;
        if (more) UIAccessibilityPostNotification(UIAccessibilityLayoutChangedNotification, _rooms.arrangedSubviews.firstObject);
    }

    _status.text = found.count == 0 ? @"Looking for RoomSync…" : found.count == 1 ? @"Tap the room to join" : @"Which room do you want to join?";
    _mark.alive = found.count == 0;
    [self updateHost:found.count == 0 && (_looked || _hintDue)];
    BOOL denied = _finder.denied;
    NSString *device = UIDevice.currentDevice.model;
    _hint.hidden = found.count > 0 || !(_hintDue || denied);
    _hintText.text = denied
        ? [NSString stringWithFormat:@"%@ does not let RoomSync look for your MacBook. Open Settings and turn on Local Network.", device]
        : [NSString stringWithFormat:@"Nothing found yet. Please check:\n\n•  RoomSync is running on the MacBook (double-click start.command).\n\n•  This %@ is in the same Wi-Fi as the MacBook.\n\n•  Local Network is on for RoomSync in Settings.", device];

    if (_auto && !_tunnel && _overlay.hidden && !self.presentedViewController) {
        for (RSRoom *room in found) {
            if (!room.fingerprint || ![RSTrustStore isLastRoom:room]) continue;
            [self connectTo:room byItself:YES];
            break;
        }
    }
}

#pragma mark Being the host

/// `main`: nothing was found, so this is the best there is to do here.
- (void)updateHost:(BOOL)main {
    NSString *device = UIDevice.currentDevice.model, *name = RSHost.roomName;
    NSString *now = [NSString stringWithFormat:@"%d %@", main, name];
    if ([now isEqualToString:_hostShown]) return;
    _hostShown = now;
    for (UIView *old in _host.arrangedSubviews) [old removeFromSuperview];
    __weak RSPickerViewController *weakSelf = self;
    NSString *why = @"Your friends’ laptops and iPhones join you. No Mac needed.";
    UIButton *host = RSButton([@"Host on this " stringByAppendingString:device], nil, @"dot.radiowaves.left.and.right", main ? RSButtonMain : RSButtonQuiet, ^{ [weakSelf hostByItself:NO]; });
    host.accessibilityHint = why;
    UIButton *change = RSButton([NSString stringWithFormat:@"Room name: %@", name], nil, @"pencil", RSButtonText, ^{ [weakSelf nameRoom]; });
    change.accessibilityHint = @"Changes the name that your friends see";
    [_host addArrangedSubview:host];
    [_host addArrangedSubview:RSLabel(why, [UIFont preferredFontForTextStyle:UIFontTextStyleSubheadline], UIColor.rsMuted)];
    [_host addArrangedSubview:change];
}

- (void)nameRoom {
    _auto = NO;
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Name of your room" message:@"Your friends see it when they look for a room." preferredStyle:UIAlertControllerStyleAlert];
    [alert addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.text = RSHost.roomName;
        field.placeholder = UIDevice.currentDevice.model;
        field.autocapitalizationType = UITextAutocapitalizationTypeSentences;
        field.clearButtonMode = UITextFieldViewModeAlways;
        field.returnKeyType = UIReturnKeyDone;
        field.accessibilityLabel = @"Name of your room";
    }];
    __weak RSPickerViewController *weakSelf = self;
    __weak UIAlertController *weakAlert = alert;
    [alert addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
    UIAlertAction *save = [UIAlertAction actionWithTitle:@"Save" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) {
        (void)a;
        RSHost.roomName = weakAlert.textFields.firstObject.text;
        [weakSelf update];
    }];
    [alert addAction:save];
    alert.preferredAction = save;
    [self presentViewController:alert animated:YES completion:nil];
}

- (void)hostByItself:(BOOL)byItself {
    RSLog("Hosting, by itself %d", byItself);
    [self backToList]; // whatever was going on
    int run = _run;
    _hosting = YES;
    __weak RSPickerViewController *weakSelf = self;
    RSHost.shared.onChange = ^{ [weakSelf hostChanged]; };
    [self show:byItself ? [NSString stringWithFormat:@"Hosting on this %@ again", UIDevice.currentDevice.model] : @"Starting your room" text:nil busy:YES
         first:@"Cancel" action:^{ [weakSelf cancelHosting]; } second:nil action:nil];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        RSPickerViewController *me = weakSelf;
        if (me && run == me->_run && RSHost.shared.state == RSHostStarting) [me->_overlay setText:@"The first time takes about 20 seconds."];
    });
    if (!byItself || RSHost.shared.state == RSHostRunning) {
        [RSHost.shared start];
        dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf hostChanged]; }); // later: this screen may only just be appearing
        return;
    }
    // When it happens by itself, there must be time to press Cancel, and to see whether somebody else is the host today.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        RSPickerViewController *me = weakSelf;
        if (!me || run != me->_run) return;
        if (me->_finder.rooms.count > 0) { [me backToList]; return; }
        [RSHost.shared start];
    });
}

- (void)hostChanged {
    if (!_hosting) return;
    RSHost *host = RSHost.shared;
    __weak RSPickerViewController *weakSelf = self;
    if (host.state == RSHostRunning && host.fingerprint) {
        ++_run;
        _hosting = NO;
        host.onChange = nil;
        RSRoom *room = [RSRoom ownWithName:RSHost.roomName port:host.port fingerprint:host.fingerprint];
        _connected(room, [[RSTunnel alloc] initWithEndpoint:room.endpoint fingerprint:room.fingerprint]);
    } else if (host.state == RSHostFailed) {
        ++_run;
        BOOL again = !host.finished;
        void (^back)(void) = ^{ [weakSelf cancelHosting]; }, (^retry)(void) = ^{ [weakSelf hostByItself:NO]; };
        [self show:@"Your room could not start" text:host.problem busy:NO first:again ? @"Try again" : @"Back" action:again ? retry : back
            second:again ? @"Back" : nil action:back];
    }
}

- (void)cancelHosting {
    [self backToList];
    RSHost.hostedLast = NO;
    [RSHost.shared stop];
}

#pragma mark Connecting

- (void)tryLastAddress {
    [_quiet close];
    _quiet = nil;
    RSRoom *room = _auto ? [RSTrustStore lastAddress] : nil;
    NSString *pin = room ? [RSTrustStore fingerprintForRoom:room] : nil;
    if (!pin) return;
    RSTunnel *tunnel = _quiet = [[RSTunnel alloc] initWithEndpoint:room.endpoint fingerprint:pin];
    __weak RSPickerViewController *weakSelf = self;
    __weak RSTunnel *weakTunnel = tunnel;
    [tunnel probeForSeconds:20 done:^(RSProblem problem, NSString *seen) {
        (void)seen;
        RSPickerViewController *me = weakSelf;
        RSTunnel *asked = weakTunnel;
        if (!me || !asked || me->_quiet != asked) return;
        [me->_quiet close];
        me->_quiet = nil;
        if (problem == RSProblemNone && me->_auto && !me->_tunnel && me->_overlay.hidden && !me.presentedViewController) [me connectTo:room byItself:YES];
    }];
}

- (void)connectTo:(RSRoom *)room byItself:(BOOL)byItself {
    RSLog("Connecting to a room, found %d, by itself %d", room.found, byItself);
    [_quiet close];
    _quiet = nil;
    [_tunnel close];
    int run = ++_run;
    RSTunnel *tunnel = _tunnel = [[RSTunnel alloc] initWithEndpoint:room.endpoint fingerprint:[RSTrustStore fingerprintForRoom:room]];
    __weak RSPickerViewController *weakSelf = self;
    [self show:[NSString stringWithFormat:@"Connecting to “%@”", room.name] text:nil busy:YES
         first:@"Cancel" action:^{ [weakSelf backToList]; } second:nil action:nil];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        RSPickerViewController *me = weakSelf;
        if (!me || run != me->_run || !me->_tunnel) return;
        [me->_overlay setText:[NSString stringWithFormat:@"If %@ asks whether RoomSync may find devices in your network, tap Allow.", UIDevice.currentDevice.model]];
    });
    NSDate *start = [NSDate date];
    [tunnel probeForSeconds:12 done:^(RSProblem problem, NSString *seen) {
        RSPickerViewController *me = weakSelf;
        if (!me || run != me->_run) return;
        if (problem != RSProblemNone) { [me failed:problem room:room seen:seen]; return; }
        // When it happens by itself, there must be time to press Cancel.
        NSTimeInterval wait = byItself ? MAX(0, 1.2 + start.timeIntervalSinceNow) : 0;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            RSPickerViewController *later = weakSelf;
            if (later && run == later->_run) [later succeeded:room seen:seen];
        });
    }];
}

- (void)succeeded:(RSRoom *)room seen:(NSString *)seen {
    RSTunnel *tunnel = _tunnel;
    if (!tunnel) return;
    ++_run;
    _tunnel = nil;
    _auto = NO;
    if (seen) [RSTrustStore setFingerprint:seen forRoom:room];
    // An address may belong to a MacBook that is in the list as well: its name says more, and it is found again elsewhere.
    for (RSRoom *other in _finder.rooms) if (seen && [other.fingerprint isEqualToString:seen]) { room = other; break; }
    [RSTrustStore rememberRoom:room fingerprint:seen];
    RSHost.hostedLast = NO;
    _connected(room, tunnel);
}

- (void)failed:(RSProblem)problem room:(RSRoom *)room seen:(NSString *)seen {
    [_tunnel close];
    _tunnel = nil;
    __weak RSPickerViewController *weakSelf = self;
    if (problem == RSProblemIdentity && seen) {
        if (!room.fingerprint) {
            [self presentViewController:RSIdentityQuestion(room.name, ^(BOOL trust) {
                RSPickerViewController *me = weakSelf;
                if (!me) return;
                if (!trust) { [me backToList]; return; }
                [RSTrustStore setFingerprint:seen forRoom:room];
                [me connectTo:room byItself:NO];
            }) animated:YES completion:nil];
            return;
        }
        // The MacBook may just have made a new certificate, and its new announcement is here already.
        for (RSRoom *newer in _finder.rooms) {
            if (![newer.key isEqualToString:room.key] || ![newer.fingerprint isEqualToString:seen]) continue;
            [self connectTo:newer byItself:NO];
            return;
        }
    }
    NSString *title, *text;
    RSDescribeProblem(problem, room, &title, &text);
    BOOL settings = problem == RSProblemLocalNetwork;
    [self show:title text:text busy:NO first:settings ? @"Open Settings" : @"Try again" action:^{
        RSPickerViewController *me = weakSelf;
        if (!me) return;
        if (settings) { [me backToList]; RSOpenSettings(); return; }
        // Take what is announced now: address and certificate may be new.
        for (RSRoom *newer in me->_finder.rooms) if (room.found && [newer.key isEqualToString:room.key]) { [me connectTo:newer byItself:NO]; return; }
        [me connectTo:room byItself:NO];
    } second:@"Back" action:^{ [weakSelf backToList]; }];
}

- (void)show:(NSString *)title text:(NSString *)text busy:(BOOL)busy first:(NSString *)first action:(void (^)(void))a second:(NSString *)second action:(void (^)(void))b {
    _overlay.hidden = NO;
    [_overlay showTitle:title text:text busy:busy first:first action:a second:second action:b];
}

- (void)backToList {
    ++_run;
    _auto = NO;
    if (_hosting) RSHost.shared.onChange = nil;
    _hosting = NO;
    [_quiet close];
    _quiet = nil;
    [_tunnel close];
    _tunnel = nil;
    _overlay.hidden = YES;
    UIAccessibilityPostNotification(UIAccessibilityScreenChangedNotification, _status);
    [self update];
}

#pragma mark Addresses

- (void)scan {
    _auto = NO;
    __weak RSPickerViewController *weakSelf = self;
    RSQRViewController *scanner = [[RSQRViewController alloc] initWithFound:^(NSString *host, uint16_t port) {
        [weakSelf connectTo:[RSRoom addressWithHost:host port:port] byItself:NO];
    }];
    scanner.modalPresentationStyle = UIModalPresentationFullScreen;
    [self presentViewController:scanner animated:YES completion:nil];
}

- (void)typeAddress:(NSString *)before wrong:(BOOL)wrong {
    _auto = NO;
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Type the address"
        message:wrong ? @"That does not look right. It should look like 192.168.1.20 or MacBook.local."
                      : @"It is in the window that opened on the MacBook, and on its RoomSync page under “Add device”."
        preferredStyle:UIAlertControllerStyleAlert];
    [alert addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.text = before;
        field.placeholder = @"192.168.1.20";
        field.keyboardType = UIKeyboardTypeURL;
        field.autocorrectionType = UITextAutocorrectionTypeNo;
        field.autocapitalizationType = UITextAutocapitalizationTypeNone;
        field.spellCheckingType = UITextSpellCheckingTypeNo;
        field.smartDashesType = UITextSmartDashesTypeNo;
        field.returnKeyType = UIReturnKeyGo;
        field.accessibilityLabel = @"Address of the MacBook";
    }];
    __weak RSPickerViewController *weakSelf = self;
    __weak UIAlertController *weakAlert = alert;
    [alert addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
    UIAlertAction *go = [UIAlertAction actionWithTitle:@"Connect" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) {
        (void)a;
        NSString *text = weakAlert.textFields.firstObject.text ?: @"";
        RSPickerViewController *me = weakSelf;
        RSAddress address;
        if (RSAddressFromTyping(text.UTF8String, &address)) [me connectTo:[RSRoom addressWithHost:@(address.host) port:address.port] byItself:NO];
        else [me typeAddress:text wrong:YES];
    }];
    [alert addAction:go];
    alert.preferredAction = go;
    [self presentViewController:alert animated:YES completion:nil];
}
@end
