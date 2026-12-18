// Apple's Liquid Glass behind the page of a window (src/main/edge/glass.ts). Electron has no option for it.
// Built by scripts/make-glass.sh. Everything newer than macOS 13 is looked up at run time, so any SDK builds it.
#import <AppKit/AppKit.h>
#import <objc/message.h>

// The few parts of Node's stable C interface (node_api.h) that are used here; the app's own binary has them.
extern "C" {
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
int napi_get_cb_info(napi_env, napi_callback_info, size_t *argc, napi_value *argv, napi_value *self, void **data);
int napi_get_buffer_info(napi_env, napi_value, void **data, size_t *length);
int napi_get_value_double(napi_env, napi_value, double *);
int napi_create_int32(napi_env, int32_t, napi_value *);
int napi_create_function(napi_env, const char *name, size_t length, napi_callback, void *data, napi_value *);
int napi_set_named_property(napi_env, napi_value object, const char *name, napi_value);
}

static NSString *const kGlass = @"nisso.glass";

/// The clearest of macOS's own glasses: what is behind bends at the rim. Not in the public headers, so it may be
/// missing one day; the public "clear" style takes its place then.
static const long long kLensVariant = 11;

static NSView *MakeGlass(NSRect frame, CGFloat radius, int *kind) {
  Class liquid = NSClassFromString(@"NSGlassEffectView");
  if (liquid) {
    NSView *view = [[liquid alloc] initWithFrame:frame];
    [view setValue:@(radius) forKey:@"cornerRadius"];
    [view setValue:@1 forKey:@"style"];  // NSGlassEffectViewStyleClear
    SEL variant = NSSelectorFromString(@"set_variant:");
    if ([view respondsToSelector:variant]) ((void (*)(id, SEL, long long))objc_msgSend)(view, variant, kLensVariant);
    *kind = 2;
    return view;
  }
  // Before macOS 26: the older blur.
  NSVisualEffectView *view = [[NSVisualEffectView alloc] initWithFrame:frame];
  view.material = NSVisualEffectMaterialHUDWindow;
  view.blendingMode = NSVisualEffectBlendingModeBehindWindow;
  view.state = NSVisualEffectStateActive;
  CGFloat side = radius * 2 + 1;
  NSImage *mask = [NSImage imageWithSize:NSMakeSize(side, side) flipped:NO drawingHandler:^BOOL(NSRect r) {
    [NSColor.blackColor set];
    [[NSBezierPath bezierPathWithRoundedRect:r xRadius:radius yRadius:radius] fill];
    return YES;
  }];
  mask.capInsets = NSEdgeInsetsMake(radius, radius, radius, radius);
  mask.resizingMode = NSImageResizingModeStretch;
  view.maskImage = mask;
  *kind = 1;
  return view;
}

// setGlass(handle, radius, top, left, right): 2 Liquid Glass, 1 blur, 0 nothing (a radius below 0 takes it away).
// `top`: the free space above and below; `left`, `right`: how far it goes past the window, where nothing shows.
static napi_value SetGlass(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  int kind = 0;
  void *data = nullptr;
  size_t size = 0;
  double n[4];
  bool ok = napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) == 0 && argc == 5 &&
            napi_get_buffer_info(env, argv[0], &data, &size) == 0 && size == sizeof(void *);
  for (int i = 0; ok && i < 4; i++) ok = napi_get_value_double(env, argv[i + 1], &n[i]) == 0;
  if (ok) {
    @autoreleasepool {
      NSView *root = (__bridge NSView *)(*reinterpret_cast<void **>(data));
      for (NSView *v in [root.subviews copy])
        if ([v.identifier isEqualToString:kGlass]) [v removeFromSuperview];
      if (n[0] >= 0) {
        NSRect b = root.bounds;
        NSRect frame = NSMakeRect(-n[2], n[1], b.size.width + n[2] + n[3], MAX(1, b.size.height - 2 * n[1]));
        NSView *glass = MakeGlass(frame, n[0], &kind);
        glass.identifier = kGlass;
        glass.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [root addSubview:glass positioned:NSWindowBelow relativeTo:nil];
      }
    }
  }
  napi_value out;
  napi_create_int32(env, kind, &out);
  return out;
}

extern "C" __attribute__((visibility("default"))) int32_t node_api_module_get_api_version_v1(void) { return 8; }

extern "C" __attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "setGlass", (size_t)-1, SetGlass, nullptr, &fn);
  napi_set_named_property(env, exports, "setGlass", fn);
  return exports;
}
