// The look of the page (public/app.css), for the few screens that belong to the app itself.
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

@interface UIColor (RoomSync)
@property (class, readonly) UIColor *rsBackground, *rsPanel, *rsRaised, *rsLine, *rsText, *rsMuted, *rsAccent, *rsOnAccent, *rsAccentInk;
@end

@interface UIFont (RoomSync)
/// Rounded, grows with the person's text size.
+ (UIFont *)rsDisplay:(CGFloat)size weight:(UIFontWeight)weight style:(UIFontTextStyle)style;
@end

typedef NS_ENUM(NSInteger, RSButtonKind) { RSButtonMain, RSButtonQuiet, RSButtonText, RSButtonRoom };

UILabel *RSLabel(NSString *_Nullable text, UIFont *font, UIColor *color);
UIButton *RSButton(NSString *title, NSString *_Nullable subtitle, NSString *_Nullable symbol, RSButtonKind kind, void (^action)(void));
UIStackView *RSStack(NSArray<UIView *> *views, CGFloat spacing);
/// Puts `content` in the middle of `view`, at most 430 points wide, and lets it scroll when it does not fit.
void RSCentre(UIView *content, UIView *view);
void RSOpenSettings(void);

/// The app's mark: sound leaving a point. `alive` sends the arcs out one after the other.
@interface RSMarkView : UIView
@property (nonatomic) BOOL alive;
@end

/// A whole screen with one message and up to two buttons.
@interface RSMessageView : UIView
- (void)showTitle:(NSString *)title text:(nullable NSString *)text busy:(BOOL)busy
            first:(nullable NSString *)first action:(nullable void (^)(void))firstAction
           second:(nullable NSString *)second action:(nullable void (^)(void))secondAction;
- (void)setText:(nullable NSString *)text;
@end

NS_ASSUME_NONNULL_END
