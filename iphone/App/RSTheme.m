#import "RSTheme.h"
#import <QuartzCore/QuartzCore.h>

static UIColor *rgb(uint32_t v) {
    return [UIColor colorWithRed:((v >> 16) & 255) / 255.0 green:((v >> 8) & 255) / 255.0 blue:(v & 255) / 255.0 alpha:1];
}
static UIColor *token(uint32_t light, uint32_t dark) {
    return [UIColor colorWithDynamicProvider:^UIColor *(UITraitCollection *t) {
        return rgb(t.userInterfaceStyle == UIUserInterfaceStyleDark ? dark : light);
    }];
}

@implementation UIColor (RoomSync)
+ (UIColor *)rsBackground { return token(0xdce7e6, 0x0e1b20); }
+ (UIColor *)rsPanel { return token(0xf3f8f7, 0x15272d); }
+ (UIColor *)rsRaised { return token(0xffffff, 0x1f363d); }
+ (UIColor *)rsLine { return token(0xbfd0cf, 0x2e474e); }
+ (UIColor *)rsText { return token(0x11282e, 0xf3eee2); }
+ (UIColor *)rsMuted { return token(0x48605f, 0xa6b8b7); }
+ (UIColor *)rsAccent { return token(0xf5a93b, 0xf6b04a); }
+ (UIColor *)rsOnAccent { return token(0x2a1800, 0x2a1800); }
+ (UIColor *)rsAccentInk { return token(0x774300, 0xfac474); }
@end

@implementation UIFont (RoomSync)
+ (UIFont *)rsDisplay:(CGFloat)size weight:(UIFontWeight)weight style:(UIFontTextStyle)style {
    UIFont *plain = [UIFont systemFontOfSize:size weight:weight];
    UIFontDescriptor *round = [plain.fontDescriptor fontDescriptorWithDesign:UIFontDescriptorSystemDesignRounded];
    return [[UIFontMetrics metricsForTextStyle:style] scaledFontForFont:round ? [UIFont fontWithDescriptor:round size:size] : plain];
}
@end

UILabel *RSLabel(NSString *text, UIFont *font, UIColor *color) {
    UILabel *label = [UILabel new];
    label.text = text;
    label.font = font;
    label.textColor = color;
    label.numberOfLines = 0;
    label.textAlignment = NSTextAlignmentCenter;
    label.adjustsFontForContentSizeCategory = YES;
    return label;
}

UIButton *RSButton(NSString *title, NSString *subtitle, NSString *symbol, RSButtonKind kind, void (^action)(void)) {
    UIButtonConfiguration *c = kind == RSButtonText ? [UIButtonConfiguration plainButtonConfiguration] : [UIButtonConfiguration filledButtonConfiguration];
    BOOL room = kind == RSButtonRoom, main = kind == RSButtonMain;
    c.title = title;
    c.subtitle = subtitle;
    c.baseForegroundColor = main ? UIColor.rsOnAccent : UIColor.rsText;
    if (kind != RSButtonText) c.baseBackgroundColor = main ? UIColor.rsAccent : UIColor.rsRaised;
    c.cornerStyle = UIButtonConfigurationCornerStyleFixed;
    c.background.cornerRadius = room ? 22 : 27;
    if (kind == RSButtonQuiet || room) { c.background.strokeColor = UIColor.rsLine; c.background.strokeWidth = 1; }
    c.contentInsets = room ? NSDirectionalEdgeInsetsMake(16, 18, 16, 18) : NSDirectionalEdgeInsetsMake(14, 20, 14, 20);
    if (symbol) {
        c.image = [UIImage systemImageNamed:symbol];
        c.imagePadding = room ? 16 : 10;
        c.preferredSymbolConfigurationForImage = [UIImageSymbolConfiguration configurationWithTextStyle:room ? UIFontTextStyleTitle2 : UIFontTextStyleBody];
        if (room) c.imageColorTransformer = ^UIColor *(UIColor *color) { (void)color; return UIColor.rsAccentInk; };
    }
    c.titlePadding = 3;
    c.titleTextAttributesTransformer = ^NSDictionary *(NSDictionary *old) {
        NSMutableDictionary *d = [old mutableCopy];
        d[NSFontAttributeName] = [UIFont rsDisplay:room ? 20 : 17 weight:kind == RSButtonText ? UIFontWeightSemibold : UIFontWeightBold style:UIFontTextStyleBody];
        return d;
    };
    c.subtitleTextAttributesTransformer = ^NSDictionary *(NSDictionary *old) {
        NSMutableDictionary *d = [old mutableCopy];
        d[NSFontAttributeName] = [UIFont preferredFontForTextStyle:UIFontTextStyleSubheadline];
        d[NSForegroundColorAttributeName] = UIColor.rsMuted;
        return d;
    };
    UIButton *button = [UIButton buttonWithConfiguration:c primaryAction:[UIAction actionWithHandler:^(UIAction *a) { (void)a; action(); }]];
    if (room) button.contentHorizontalAlignment = UIControlContentHorizontalAlignmentLeading;
    [button.heightAnchor constraintGreaterThanOrEqualToConstant:room ? 76 : 54].active = YES;
    [button setContentCompressionResistancePriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisVertical];
    return button;
}

UIStackView *RSStack(NSArray<UIView *> *views, CGFloat spacing) {
    UIStackView *stack = [[UIStackView alloc] initWithArrangedSubviews:views];
    stack.axis = UILayoutConstraintAxisVertical;
    stack.spacing = spacing;
    return stack;
}

void RSCentre(UIView *content, UIView *view) {
    UIScrollView *scroll = [UIScrollView new];
    UIView *page = [UIView new];
    for (UIView *v in @[scroll, page, content]) v.translatesAutoresizingMaskIntoConstraints = NO;
    [view addSubview:scroll];
    [scroll addSubview:page];
    [page addSubview:content];
    UILayoutGuide *safe = view.safeAreaLayoutGuide, *inside = scroll.contentLayoutGuide, *frame = scroll.frameLayoutGuide;
    NSLayoutConstraint *wide = [content.widthAnchor constraintEqualToAnchor:page.widthAnchor constant:-48];
    wide.priority = UILayoutPriorityRequired - 1;
    [NSLayoutConstraint activateConstraints:@[
        [scroll.topAnchor constraintEqualToAnchor:safe.topAnchor], [scroll.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor],
        [scroll.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor], [scroll.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [page.topAnchor constraintEqualToAnchor:inside.topAnchor], [page.bottomAnchor constraintEqualToAnchor:inside.bottomAnchor],
        [page.leadingAnchor constraintEqualToAnchor:inside.leadingAnchor], [page.trailingAnchor constraintEqualToAnchor:inside.trailingAnchor],
        [page.widthAnchor constraintEqualToAnchor:frame.widthAnchor], [page.heightAnchor constraintGreaterThanOrEqualToAnchor:frame.heightAnchor],
        [content.centerXAnchor constraintEqualToAnchor:page.centerXAnchor], [content.centerYAnchor constraintEqualToAnchor:page.centerYAnchor],
        [content.topAnchor constraintGreaterThanOrEqualToAnchor:page.topAnchor constant:24],
        [content.bottomAnchor constraintLessThanOrEqualToAnchor:page.bottomAnchor constant:-24],
        wide, [content.widthAnchor constraintLessThanOrEqualToConstant:430],
    ]];
}

void RSOpenSettings(void) {
    [UIApplication.sharedApplication openURL:[NSURL URLWithString:UIApplicationOpenSettingsURLString] options:@{} completionHandler:nil];
}

@implementation RSMarkView {
    CAShapeLayer *_dot;
    NSArray<CAShapeLayer *> *_arcs;
}

- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        _dot = [CAShapeLayer layer];
        NSMutableArray *arcs = [NSMutableArray array];
        for (int i = 0; i < 3; i++) {
            CAShapeLayer *arc = [CAShapeLayer layer];
            arc.fillColor = nil;
            arc.lineCap = kCALineCapRound;
            [self.layer addSublayer:arc];
            [arcs addObject:arc];
        }
        _arcs = arcs;
        [self.layer addSublayer:_dot];
        self.isAccessibilityElement = NO;
        [self setContentHuggingPriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisVertical];
        // iOS removes animations when the app leaves the screen.
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [center addObserver:self selector:@selector(animate) name:UISceneWillEnterForegroundNotification object:nil];
        [center addObserver:self selector:@selector(animate) name:UIAccessibilityReduceMotionStatusDidChangeNotification object:nil];
    }
    return self;
}

- (CGSize)intrinsicContentSize { return CGSizeMake(92, 92); }

- (void)layoutSubviews {
    [super layoutSubviews];
    // The same drawing as the page's #i-mark, 28 x 28: centre, radius and half the opening of every arc.
    static const CGFloat arcs[3][3] = {{3.775, 9, 0.8071}, {5.702, 14, 0.7956}, {6.033, 19.5, 0.6956}};
    CGFloat s = MIN(self.bounds.size.width, self.bounds.size.height) / 28;
    CGFloat x = (self.bounds.size.width - 28 * s) / 2, y = (self.bounds.size.height - 28 * s) / 2;
    for (int i = 0; i < 3; i++) {
        _arcs[(NSUInteger)i].path = [UIBezierPath bezierPathWithArcCenter:CGPointMake(x + arcs[i][0] * s, y + 14 * s) radius:arcs[i][1] * s
                                                              startAngle:-arcs[i][2] endAngle:arcs[i][2] clockwise:YES].CGPath;
        _arcs[(NSUInteger)i].lineWidth = 2.4 * s;
    }
    _dot.path = [UIBezierPath bezierPathWithOvalInRect:CGRectMake(x + 2 * s, y + 11 * s, 6 * s, 6 * s)].CGPath;
    [self paint];
}

- (void)traitCollectionDidChange:(UITraitCollection *)previous {
    [super traitCollectionDidChange:previous];
    [self paint];
}

- (void)didMoveToWindow {
    [super didMoveToWindow];
    [self animate];
}

- (void)paint {
    CGColorRef color = [UIColor.rsAccentInk resolvedColorWithTraitCollection:self.traitCollection].CGColor;
    _dot.fillColor = color;
    for (CAShapeLayer *arc in _arcs) arc.strokeColor = color;
}

- (void)setAlive:(BOOL)alive {
    _alive = alive;
    [self animate];
}

- (void)animate {
    BOOL move = _alive && self.window && !UIAccessibilityIsReduceMotionEnabled();
    for (NSUInteger i = 0; i < 3; i++) {
        [_arcs[i] removeAnimationForKey:@"wave"];
        if (!move) continue;
        CAKeyframeAnimation *a = [CAKeyframeAnimation animationWithKeyPath:@"opacity"];
        a.values = @[@0.25, @1, @0.25, @0.25];
        a.keyTimes = @[@0, @0.25, @0.7, @1];
        a.duration = 2.4;
        a.timeOffset = 2.4 - 0.32 * (double)i; // the outer arcs follow
        a.repeatCount = HUGE_VALF;
        [_arcs[i] addAnimation:a forKey:@"wave"];
    }
}
@end

@implementation RSMessageView {
    RSMarkView *_mark;
    UILabel *_title, *_text;
    UIStackView *_buttons;
}

- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.backgroundColor = UIColor.rsBackground;
        self.accessibilityViewIsModal = YES;
        _mark = [RSMarkView new];
        _title = RSLabel(nil, [UIFont rsDisplay:26 weight:UIFontWeightBold style:UIFontTextStyleTitle1], UIColor.rsText);
        _title.accessibilityTraits |= UIAccessibilityTraitHeader;
        _text = RSLabel(nil, [UIFont preferredFontForTextStyle:UIFontTextStyleBody], UIColor.rsMuted);
        _buttons = RSStack(@[], 12);
        UIStackView *all = RSStack(@[_mark, _title, _text, _buttons], 14);
        [all setCustomSpacing:22 afterView:_mark];
        [all setCustomSpacing:28 afterView:_text];
        RSCentre(all, self);
    }
    return self;
}

- (void)showTitle:(NSString *)title text:(NSString *)text busy:(BOOL)busy
            first:(NSString *)first action:(void (^)(void))firstAction second:(NSString *)second action:(void (^)(void))secondAction {
    _title.text = title;
    [self setText:text];
    _mark.alive = busy;
    for (UIView *old in _buttons.arrangedSubviews) [old removeFromSuperview];
    if (first) [_buttons addArrangedSubview:RSButton(first, nil, nil, busy ? RSButtonQuiet : RSButtonMain, ^{ if (firstAction) firstAction(); })];
    if (second) [_buttons addArrangedSubview:RSButton(second, nil, nil, RSButtonQuiet, ^{ if (secondAction) secondAction(); })];
    UIAccessibilityPostNotification(UIAccessibilityScreenChangedNotification, _title);
}

- (void)setText:(NSString *)text {
    _text.text = text;
    _text.hidden = text.length == 0;
}
@end
