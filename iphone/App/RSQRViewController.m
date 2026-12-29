#import "RSQRViewController.h"
#import "RSAddress.h"
#import "RSTheme.h"
#import "RSLog.h"
#import <AVFoundation/AVFoundation.h>
#import <QuartzCore/QuartzCore.h>

@interface RSQRViewController () <AVCaptureMetadataOutputObjectsDelegate>
@end

@implementation RSQRViewController {
    void (^_found)(NSString *, uint16_t);
    AVCaptureSession *_session;
    dispatch_queue_t _camera; // starting and stopping takes long; never on the main queue
    AVCaptureVideoPreviewLayer *_preview;
    UILabel *_text;
    UIView *_card, *_frame;
    BOOL _done;
}

- (instancetype)initWithFound:(void (^)(NSString *, uint16_t))found {
    if ((self = [super initWithNibName:nil bundle:nil])) {
        _found = [found copy];
        _camera = dispatch_queue_create("roomsync.camera", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

- (UIStatusBarStyle)preferredStatusBarStyle { return UIStatusBarStyleLightContent; }

- (void)viewDidLoad {
    [super viewDidLoad];
    // The camera picture is dark or light by itself: the dark colours are readable on both.
    self.overrideUserInterfaceStyle = UIUserInterfaceStyleDark;
    self.view.backgroundColor = UIColor.rsBackground;
    __weak RSQRViewController *weakSelf = self;

    _frame = [UIView new];
    _frame.layer.borderColor = [UIColor.rsAccent resolvedColorWithTraitCollection:[UITraitCollection traitCollectionWithUserInterfaceStyle:UIUserInterfaceStyleDark]].CGColor;
    _frame.layer.borderWidth = 4;
    _frame.layer.cornerRadius = 28;
    _frame.userInteractionEnabled = NO;
    _frame.hidden = YES;

    _text = RSLabel(@"On the MacBook, press “Add device” and point the camera at the code.", [UIFont preferredFontForTextStyle:UIFontTextStyleBody], UIColor.rsText);
    UIButton *close = RSButton(@"Cancel", nil, nil, RSButtonQuiet, ^{ [weakSelf dismissViewControllerAnimated:YES completion:nil]; });
    UIStackView *card = RSStack(@[_text, close], 14);
    card.layoutMarginsRelativeArrangement = YES;
    card.directionalLayoutMargins = NSDirectionalEdgeInsetsMake(20, 20, 20, 20);
    card.backgroundColor = UIColor.rsPanel;
    card.layer.cornerRadius = 28;
    _card = card;

    for (UIView *v in @[_frame, card]) { v.translatesAutoresizingMaskIntoConstraints = NO; [self.view addSubview:v]; }
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    NSLayoutConstraint *big = [_frame.widthAnchor constraintEqualToConstant:260], *wide = [card.widthAnchor constraintEqualToAnchor:safe.widthAnchor constant:-32];
    big.priority = wide.priority = UILayoutPriorityDefaultHigh;
    [NSLayoutConstraint activateConstraints:@[
        big, wide, [card.widthAnchor constraintLessThanOrEqualToConstant:430],
        [_frame.heightAnchor constraintEqualToAnchor:_frame.widthAnchor],
        [_frame.widthAnchor constraintLessThanOrEqualToAnchor:safe.widthAnchor constant:-48],
        [_frame.centerXAnchor constraintEqualToAnchor:safe.centerXAnchor],
        [_frame.topAnchor constraintGreaterThanOrEqualToAnchor:safe.topAnchor constant:16],
        [card.topAnchor constraintGreaterThanOrEqualToAnchor:_frame.bottomAnchor constant:20],
        [card.centerXAnchor constraintEqualToAnchor:safe.centerXAnchor],
        [card.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor constant:-16],
    ]];
    NSLayoutConstraint *middle = [_frame.centerYAnchor constraintEqualToAnchor:safe.centerYAnchor constant:-70];
    middle.priority = UILayoutPriorityDefaultLow;
    middle.active = YES;

    [self askForCamera];
}

- (void)askForCamera {
    __weak RSQRViewController *weakSelf = self;
    switch ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo]) {
        case AVAuthorizationStatusAuthorized: [self startCamera]; break;
        case AVAuthorizationStatusNotDetermined: {
            [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    RSQRViewController *me = weakSelf;
                    if (granted) [me startCamera]; else [me noCamera:YES];
                });
            }];
            break;
        }
        default: [self noCamera:YES]; break;
    }
}

- (void)noCamera:(BOOL)settings {
    _frame.hidden = YES;
    _text.text = settings ? @"RoomSync may not use the camera. Allow it in Settings, or type the address."
                          : @"The camera does not start. You can type the address.";
    if (settings) [(UIStackView *)_card insertArrangedSubview:RSButton(@"Open Settings", nil, nil, RSButtonMain, ^{ RSOpenSettings(); }) atIndex:1];
    UIAccessibilityPostNotification(UIAccessibilityScreenChangedNotification, _text);
}

- (void)startCamera {
    AVCaptureDevice *camera = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    NSError *error = nil;
    AVCaptureDeviceInput *input = camera ? [AVCaptureDeviceInput deviceInputWithDevice:camera error:&error] : nil;
    AVCaptureSession *session = [AVCaptureSession new];
    AVCaptureMetadataOutput *output = [AVCaptureMetadataOutput new];
    if (!input || ![session canAddInput:input] || ![session canAddOutput:output]) {
        RSLogError("No camera: %{public}@", error);
        [self noCamera:NO];
        return;
    }
    [session addInput:input];
    [session addOutput:output]; // only after this the types are available
    if (![output.availableMetadataObjectTypes containsObject:AVMetadataObjectTypeQRCode]) { [self noCamera:NO]; return; }
    [output setMetadataObjectsDelegate:self queue:dispatch_get_main_queue()];
    output.metadataObjectTypes = @[AVMetadataObjectTypeQRCode];
    _session = session;
    _preview = [AVCaptureVideoPreviewLayer layerWithSession:session];
    _preview.videoGravity = AVLayerVideoGravityResizeAspectFill;
    [self.view.layer insertSublayer:_preview atIndex:0];
    _frame.hidden = NO;
    [self.view setNeedsLayout];
    [self run:YES];
}

- (void)run:(BOOL)on {
    AVCaptureSession *session = _session;
    if (session) dispatch_async(_camera, ^{ if (on) [session startRunning]; else [session stopRunning]; });
}

- (void)viewWillAppear:(BOOL)animated { [super viewWillAppear:animated]; if (_session && !_done) [self run:YES]; }
- (void)viewDidDisappear:(BOOL)animated { [super viewDidDisappear:animated]; [self run:NO]; }

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    [CATransaction begin];
    CATransaction.disableActions = YES;
    _preview.frame = self.view.bounds;
    [CATransaction commit];
    AVCaptureConnection *connection = _preview.connection;
    if (!connection) return;
    UIInterfaceOrientation o = self.view.window.windowScene.interfaceOrientation;
    if (@available(iOS 17.0, *)) {
        CGFloat angle = o == UIInterfaceOrientationLandscapeRight ? 0 : o == UIInterfaceOrientationLandscapeLeft ? 180
            : o == UIInterfaceOrientationPortraitUpsideDown ? 270 : 90;
        if ([connection isVideoRotationAngleSupported:angle]) connection.videoRotationAngle = angle;
    } else if (connection.supportsVideoOrientation) {
        connection.videoOrientation = o == UIInterfaceOrientationLandscapeRight ? AVCaptureVideoOrientationLandscapeRight
            : o == UIInterfaceOrientationLandscapeLeft ? AVCaptureVideoOrientationLandscapeLeft
            : o == UIInterfaceOrientationPortraitUpsideDown ? AVCaptureVideoOrientationPortraitUpsideDown : AVCaptureVideoOrientationPortrait;
    }
}

- (void)viewWillTransitionToSize:(CGSize)size withTransitionCoordinator:(id<UIViewControllerTransitionCoordinator>)coordinator {
    [super viewWillTransitionToSize:size withTransitionCoordinator:coordinator];
    // Half a turn does not change the size, a quarter does; both need the new direction, which is known only afterwards.
    [coordinator animateAlongsideTransition:nil completion:^(id<UIViewControllerTransitionCoordinatorContext> c) { (void)c; [self.view setNeedsLayout]; }];
}

- (void)captureOutput:(AVCaptureOutput *)output didOutputMetadataObjects:(NSArray<__kindof AVMetadataObject *> *)objects fromConnection:(AVCaptureConnection *)connection {
    (void)output; (void)connection;
    if (_done) return;
    BOOL other = NO;
    for (AVMetadataObject *object in objects) {
        if (![object isKindOfClass:AVMetadataMachineReadableCodeObject.class]) continue;
        NSString *value = ((AVMetadataMachineReadableCodeObject *)object).stringValue;
        if (!value) continue;
        RSAddress address;
        if (!RSAddressFromCode(value.UTF8String, &address)) { other = YES; continue; }
        _done = YES;
        [self run:NO];
        [[UINotificationFeedbackGenerator new] notificationOccurred:UINotificationFeedbackTypeSuccess];
        NSString *host = @(address.host);
        uint16_t port = address.port;
        void (^found)(NSString *, uint16_t) = _found;
        [self dismissViewControllerAnimated:YES completion:^{ found(host, port); }];
        return;
    }
    if (other) _text.text = @"This code is not from RoomSync. On the MacBook, press “Add device” to see the right one.";
}
@end
