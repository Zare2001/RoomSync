#import "SceneDelegate.h"
#import "RSPickerViewController.h"
#import "RSRoomViewController.h"
#import "RSRoomFinder.h"
#import "RSHost.h"
#import "RSTheme.h"
#import "RSLog.h"

/// Tells about every touch, wherever it lands.
@interface RSWindow : UIWindow
@property (nonatomic, copy) void (^onTouch)(void);
@end
@implementation RSWindow
- (void)sendEvent:(UIEvent *)event {
    if (event.type == UIEventTypeTouches && _onTouch) _onTouch();
    [super sendEvent:event];
}
@end

@implementation SceneDelegate {
    RSRoomFinder *_finder;
    RSPickerViewController *_picker;
    RSRoomViewController *_roomScreen;
}

- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    (void)session; (void)options;
    if (![scene isKindOfClass:UIWindowScene.class]) return;
    RSWindow *window = [[RSWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    window.backgroundColor = UIColor.rsBackground;
    window.tintColor = UIColor.rsAccentInk;
    __weak SceneDelegate *weakSelf = self;
    window.onTouch = ^{ SceneDelegate *me = weakSelf; if (me) [me->_roomScreen touched]; };
    self.window = window;
    _finder = [RSRoomFinder new];
    [self showPicker:YES];
    [window makeKeyAndVisible];
    // The search starts in sceneWillEnterForeground, which follows.
}

- (void)show:(UIViewController *)controller {
    UIWindow *window = self.window;
    if (!window.rootViewController) { window.rootViewController = controller; return; }
    if (window.rootViewController.presentedViewController) [window.rootViewController dismissViewControllerAnimated:NO completion:nil];
    [UIView transitionWithView:window duration:0.25 options:UIViewAnimationOptionTransitionCrossDissolve animations:^{
        BOOL before = UIView.areAnimationsEnabled;
        UIView.animationsEnabled = NO;
        window.rootViewController = controller;
        UIView.animationsEnabled = before;
    } completion:nil];
}

- (void)showPicker:(BOOL)autoConnect {
    __weak SceneDelegate *weakSelf = self;
    _roomScreen = nil;
    _finder.inRoom = NO;
    _picker = [[RSPickerViewController alloc] initWithFinder:_finder autoConnect:autoConnect connected:^(RSRoom *room, RSTunnel *tunnel) {
        [weakSelf showRoom:room tunnel:tunnel];
    }];
    [self show:_picker];
}

- (void)showRoom:(RSRoom *)room tunnel:(RSTunnel *)tunnel {
    __weak SceneDelegate *weakSelf = self;
    _picker = nil;
    _finder.inRoom = YES;
    _roomScreen = [[RSRoomViewController alloc] initWithRoom:room tunnel:tunnel leave:^{ [weakSelf showPicker:NO]; }];
    // The search goes on: it is how a new certificate of the host becomes known.
    _finder.onChange = ^{
        SceneDelegate *me = weakSelf;
        if (me) [me->_roomScreen roomsFound:me->_finder.rooms];
    };
    [self show:_roomScreen];
    [_roomScreen roomsFound:_finder.rooms];
}

- (void)sceneDidDisconnect:(UIScene *)scene {
    (void)scene;
    // A room on this device goes on without a window. When the app is closed for good, it ends with it.
    [_roomScreen close];
    [_finder stop];
}

- (void)sceneWillEnterForeground:(UIScene *)scene {
    (void)scene;
    [_finder start]; // iOS ends the search while the app is stopped, without a word
    [RSHost.shared wake]; // and with it the room, if this device is the host
    [_picker enterForeground];
    [_roomScreen enterForeground];
}

- (void)sceneDidEnterBackground:(UIScene *)scene {
    (void)scene;
    [_roomScreen enterBackground];
    [_finder stop];
}

- (void)sceneDidBecomeActive:(UIScene *)scene {
    (void)scene;
    // Perhaps the person has just answered whether the app may look for devices.
    if (_picker) [_finder startIfEmpty];
    [_roomScreen becomeActive];
}

- (void)sceneWillResignActive:(UIScene *)scene {
    (void)scene;
    [_roomScreen resignActive];
}
@end
