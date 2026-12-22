import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

class JarvisColors {
  JarvisColors._();

  static const void_ = Color(0xFF050B14);
  static const panel = Color(0xFF0A1626);
  static const panelRaised = Color(0xFF0E1D31);
  static const hairline = Color(0xFF1C3550);
  static const hairlineStrong = Color(0xFF2A4D72);

  static const cyan = Color(0xFF38D6FF);
  static const cyanBright = Color(0xFF9BEBFF);
  static const cyanDim = Color(0xFF237A99);
  static const indigo = Color(0xFF6C7CFF);
  static const amber = Color(0xFFFFE3A3);
  static const signal = Color(0xFF4DE3A6);
  static const danger = Color(0xFFFF7A3D);

  static const ink = Color(0xFFD8ECF7);
  static const inkMuted = Color(0xFF7F9BB3);
  static const inkFaint = Color(0xFF4B647B);
}

/// Spacing scale (logical px). Use these instead of ad-hoc literals.
class JarvisSpace {
  JarvisSpace._();

  static const xs = 4.0;
  static const sm = 8.0;
  static const md = 12.0;
  static const lg = 16.0;
  static const xl = 24.0;
  static const xxl = 32.0;

  /// Minimum interactive size (Material / WCAG target size).
  static const minTap = 48.0;

  /// Max width of the conversation column on wide screens.
  static const contentMaxWidth = 760.0;

  /// Width from which the UI switches to the desktop layout.
  static const wideBreakpoint = 720.0;
}

/// Corner bevels / radii used by [HudPanel] and controls.
class JarvisRadius {
  JarvisRadius._();

  static const sm = 6.0;
  static const md = 10.0;
  static const lg = 16.0;
  static const bubble = 16.0;
  static const pill = 999.0;
}

/// Semantic colours that are not part of the raw palette.
class JarvisSurface {
  JarvisSurface._();

  static const dangerPanel = Color(0xFF2B1610);
  static const warnPanel = Color(0xFF2A2514);
  static const glass = Color(0xB80A1626);
  static const glassBorder = Color(0x991C3550);
}

/// Type scale built on the two bundled families. `mono` styles are for
/// machine-readable text (status readouts, code, tool params).
class JarvisText {
  JarvisText._();

  static const title = TextStyle(fontFamily: JarvisType.display, fontSize: 22, fontWeight: FontWeight.w600, height: 1.2, color: JarvisColors.ink);
  static const heading = TextStyle(fontFamily: JarvisType.display, fontSize: 17, fontWeight: FontWeight.w600, color: JarvisColors.ink);
  static const body = TextStyle(fontFamily: JarvisType.display, fontSize: 15, height: 1.5, color: JarvisColors.ink);
  static const bodySmall = TextStyle(fontFamily: JarvisType.display, fontSize: 13, height: 1.4, color: JarvisColors.inkMuted);
  static const caption = TextStyle(fontFamily: JarvisType.display, fontSize: 12, color: JarvisColors.inkMuted);
  static const label = TextStyle(fontFamily: JarvisType.display, fontSize: 13, fontWeight: FontWeight.w600, color: JarvisColors.ink);
  static const mono = TextStyle(fontFamily: JarvisType.mono, fontSize: 12, color: JarvisColors.inkMuted);
  static const monoSmall = TextStyle(fontFamily: JarvisType.mono, fontSize: 11, color: JarvisColors.inkMuted);
  static const overline = TextStyle(fontFamily: JarvisType.mono, fontSize: 11, letterSpacing: 1.3, fontWeight: FontWeight.w500, color: JarvisColors.cyan);
  // Faint text (inkFaint) is only for decorative hints: it is below 4.5:1.
}

class JarvisType {
  JarvisType._();

  static const display = 'Space Grotesk';
  static const mono = 'IBM Plex Mono';
}

ThemeData buildJarvisTheme() {
  final base = ThemeData.dark(useMaterial3: true);

  final textTheme = base.textTheme
      .apply(fontFamily: JarvisType.display, bodyColor: JarvisColors.ink, displayColor: JarvisColors.ink)
      .copyWith(
        titleLarge: const TextStyle(fontFamily: JarvisType.display, fontWeight: FontWeight.w600, fontSize: 20, letterSpacing: 0.2),
        titleMedium: const TextStyle(fontFamily: JarvisType.display, fontWeight: FontWeight.w600, fontSize: 16),
        bodyLarge: const TextStyle(fontFamily: JarvisType.display, fontSize: 15, height: 1.5),
        bodyMedium: const TextStyle(fontFamily: JarvisType.display, fontSize: 14, height: 1.45),
        labelLarge: const TextStyle(fontFamily: JarvisType.display, fontWeight: FontWeight.w600, fontSize: 14),
      );

  return base.copyWith(
    scaffoldBackgroundColor: JarvisColors.void_,
    colorScheme: base.colorScheme.copyWith(
      surface: JarvisColors.void_,
      primary: JarvisColors.cyan,
      secondary: JarvisColors.amber,
      error: JarvisColors.danger,
    ),
    textTheme: textTheme,
    appBarTheme: const AppBarTheme(
      backgroundColor: JarvisColors.void_,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      centerTitle: false,
      titleTextStyle: TextStyle(
        fontFamily: JarvisType.display,
        fontWeight: FontWeight.w600,
        fontSize: 17,
        letterSpacing: 1.5,
        color: JarvisColors.ink,
      ),
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: JarvisColors.panel,
      hintStyle: const TextStyle(color: JarvisColors.inkFaint),
      labelStyle: const TextStyle(color: JarvisColors.inkMuted),
      contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(JarvisRadius.md),
        borderSide: const BorderSide(color: JarvisColors.hairline),
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(JarvisRadius.md),
        borderSide: const BorderSide(color: JarvisColors.hairline),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(JarvisRadius.md),
        borderSide: const BorderSide(color: JarvisColors.cyan, width: 1.4),
      ),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        backgroundColor: JarvisColors.cyan,
        foregroundColor: JarvisColors.void_,
        textStyle: const TextStyle(fontFamily: JarvisType.display, fontWeight: FontWeight.w600, fontSize: 14),
        shape: const RoundedRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(JarvisRadius.md))),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        foregroundColor: JarvisColors.ink,
        side: const BorderSide(color: JarvisColors.hairline),
        textStyle: const TextStyle(fontFamily: JarvisType.display, fontWeight: FontWeight.w600, fontSize: 14),
        shape: const RoundedRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(JarvisRadius.md))),
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        foregroundColor: JarvisColors.cyan,
        textStyle: const TextStyle(fontFamily: JarvisType.display, fontWeight: FontWeight.w600, fontSize: 13),
      ),
    ),
    switchTheme: SwitchThemeData(
      thumbColor: WidgetStateProperty.resolveWith((states) =>
          states.contains(WidgetState.selected) ? JarvisColors.cyan : JarvisColors.inkMuted),
      trackColor: WidgetStateProperty.resolveWith((states) =>
          states.contains(WidgetState.selected) ? JarvisColors.cyanDim : JarvisColors.panelRaised),
      trackOutlineColor: WidgetStateProperty.resolveWith((states) =>
          states.contains(WidgetState.selected) ? Colors.transparent : JarvisColors.hairlineStrong),
    ),
    dividerTheme: const DividerThemeData(color: JarvisColors.hairline, space: 1),
    iconTheme: const IconThemeData(color: JarvisColors.inkMuted),
    visualDensity: VisualDensity.standard,
    snackBarTheme: const SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      backgroundColor: JarvisColors.panelRaised,
      contentTextStyle: TextStyle(fontFamily: JarvisType.display, color: JarvisColors.ink, fontSize: 13.5),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.all(Radius.circular(JarvisRadius.md)),
        side: BorderSide(color: JarvisColors.hairline),
      ),
    ),
    bottomSheetTheme: const BottomSheetThemeData(
      backgroundColor: JarvisColors.panel,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(JarvisRadius.lg + 4)),
        side: BorderSide(color: JarvisSurface.glassBorder),
      ),
      surfaceTintColor: Colors.transparent,
      showDragHandle: true,
      dragHandleColor: JarvisColors.hairline,
      constraints: BoxConstraints(maxWidth: 640),
    ),
    dialogTheme: const DialogThemeData(
      backgroundColor: JarvisColors.panel,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.all(Radius.circular(JarvisRadius.lg)),
        side: BorderSide(color: JarvisColors.hairline),
      ),
    ),
    tooltipTheme: const TooltipThemeData(
      waitDuration: Duration(milliseconds: 500),
      textStyle: TextStyle(fontFamily: JarvisType.display, fontSize: 12, color: JarvisColors.ink),
      decoration: BoxDecoration(color: JarvisColors.panelRaised, border: Border.fromBorderSide(BorderSide(color: JarvisColors.hairline))),
    ),
    focusColor: JarvisColors.cyan.withValues(alpha: 0.18),
    hoverColor: JarvisColors.cyan.withValues(alpha: 0.08),
    chipTheme: ChipThemeData(
      backgroundColor: JarvisColors.panel,
      selectedColor: JarvisColors.cyan.withValues(alpha: 0.16),
      checkmarkColor: JarvisColors.cyan,
      side: const BorderSide(color: JarvisColors.hairline),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(JarvisRadius.pill)),
      labelStyle: const TextStyle(fontFamily: JarvisType.display, fontSize: 13, fontWeight: FontWeight.w600, color: JarvisColors.ink),
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: JarvisColors.panel,
      surfaceTintColor: Colors.transparent,
      indicatorColor: JarvisColors.cyan.withValues(alpha: 0.14),
      indicatorShape: const StadiumBorder(),
      iconTheme: WidgetStateProperty.resolveWith((states) =>
          IconThemeData(color: states.contains(WidgetState.selected) ? JarvisColors.cyan : JarvisColors.inkMuted)),
      labelTextStyle: WidgetStateProperty.resolveWith((states) => TextStyle(
            fontFamily: JarvisType.display,
            fontSize: 12,
            fontWeight: FontWeight.w600,
            color: states.contains(WidgetState.selected) ? JarvisColors.cyan : JarvisColors.inkMuted,
          )),
    ),
    cardTheme: CardThemeData(
      color: JarvisSurface.glass,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      margin: EdgeInsets.zero,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(JarvisRadius.lg),
        side: const BorderSide(color: JarvisSurface.glassBorder),
      ),
    ),
    progressIndicatorTheme: const ProgressIndicatorThemeData(color: JarvisColors.cyan),
  );
}

class HudPanel extends StatelessWidget {
  const HudPanel({
    super.key,
    required this.child,
    this.color = JarvisColors.panel,
    this.borderColor = JarvisSurface.glassBorder,
    this.accentColor,
    this.padding = const EdgeInsets.all(JarvisSpace.lg),
    this.margin,
    this.radius = JarvisRadius.lg,
  });

  final Widget child;
  final Color color;
  final Color borderColor;
  final Color? accentColor;
  final EdgeInsetsGeometry padding;
  final EdgeInsetsGeometry? margin;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final accent = accentColor;
    return Container(
      margin: margin,
      decoration: ShapeDecoration(
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [Color.lerp(color, JarvisColors.cyan, 0.035)!, color],
        ),
        shadows: const [BoxShadow(color: Color(0x59000000), blurRadius: 18, offset: Offset(0, 8))],
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.all(Radius.circular(radius)),
          side: BorderSide(color: accent?.withValues(alpha: 0.7) ?? borderColor, width: 1),
        ),
      ),
      child: Padding(padding: padding, child: child),
    );
  }
}

enum CoreState { offline, idle, listening, thinking, speaking, error }

Color coreColor(CoreState state) => switch (state) {
      CoreState.offline => JarvisColors.inkFaint,
      CoreState.idle => JarvisColors.cyan,
      CoreState.listening => JarvisColors.cyanBright,
      CoreState.thinking => JarvisColors.indigo,
      CoreState.speaking => JarvisColors.amber,
      CoreState.error => JarvisColors.danger,
    };

class HoloCore extends StatefulWidget {
  const HoloCore({super.key, this.size = 24, this.state = CoreState.idle});

  final double size;
  final CoreState state;

  @override
  State<HoloCore> createState() => _HoloCoreState();
}

class _HoloCoreState extends State<HoloCore> with SingleTickerProviderStateMixin, WidgetsBindingObserver {
  late final AnimationController _controller = AnimationController(vsync: this, duration: const Duration(seconds: 6));
  bool _foreground = true;
  bool _reduced = false;

  bool get _moving => _foreground && !_reduced && (widget.state == CoreState.thinking || widget.state == CoreState.listening || widget.state == CoreState.speaking || widget.state == CoreState.idle);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _foreground = (WidgetsBinding.instance.lifecycleState ?? AppLifecycleState.resumed) == AppLifecycleState.resumed;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduced = MediaQuery.maybeOf(context)?.disableAnimations ?? false;
    _sync();
  }

  @override
  void didUpdateWidget(HoloCore oldWidget) {
    super.didUpdateWidget(oldWidget);
    _sync();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    _sync();
  }

  void _sync() {
    if (_moving) {
      if (!_controller.isAnimating) _controller.repeat();
    } else {
      _controller.stop();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _controller.dispose();
    super.dispose();
  }

  String get _label => switch (widget.state) {
        CoreState.offline => 'Jarvis is offline',
        CoreState.idle => 'Jarvis is ready',
        CoreState.listening => 'Jarvis is listening',
        CoreState.thinking => 'Jarvis is working',
        CoreState.speaking => 'Jarvis is speaking',
        CoreState.error => 'Jarvis has a problem',
      };

  @override
  Widget build(BuildContext context) {
    return Semantics(
      label: _label,
      child: ExcludeSemantics(
        child: RepaintBoundary(
          child: AnimatedBuilder(
            animation: _controller,
            builder: (context, _) => CustomPaint(
              size: Size.square(widget.size),
              painter: HoloCorePainter(state: widget.state, t: _moving ? _controller.value : 0),
            ),
          ),
        ),
      ),
    );
  }
}

class HoloCorePainter extends CustomPainter {
  HoloCorePainter({required this.state, required this.t});

  final CoreState state;
  final double t;

  @override
  void paint(Canvas canvas, Size size) {
    final c = size.center(Offset.zero);
    final r = size.width / 2;
    final color = coreColor(state);
    final small = size.width < 40;
    final stroke = small ? 1.3 : 2.0;
    final tau = math.pi * 2;
    final breath = state == CoreState.offline ? 0.0 : (0.5 + 0.5 * math.sin(t * tau));

    final glow = Paint()
      ..shader = RadialGradient(colors: [color.withValues(alpha: state == CoreState.offline ? 0.06 : 0.22 + breath * 0.14), color.withValues(alpha: 0)])
          .createShader(Rect.fromCircle(center: c, radius: r));
    canvas.drawCircle(c, r, glow);

    final ring = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = stroke
      ..strokeCap = StrokeCap.round;

    ring.color = color.withValues(alpha: state == CoreState.offline ? 0.45 : 0.9);
    final outer = r - stroke;
    if (state == CoreState.error) {
      for (var i = 0; i < 3; i++) {
        canvas.drawArc(Rect.fromCircle(center: c, radius: outer), -1.2 + i * tau / 3, tau / 3 - 0.8, false, ring);
      }
    } else if (state == CoreState.offline) {
      canvas.drawCircle(c, outer, ring);
    } else {
      final spin = t * tau * (state == CoreState.thinking ? 1.0 : 0.33);
      for (var i = 0; i < 3; i++) {
        canvas.drawArc(Rect.fromCircle(center: c, radius: outer), spin + i * tau / 3, tau / 3 - 0.55, false, ring);
      }
    }

    final inner = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = stroke * 0.7
      ..color = color.withValues(alpha: state == CoreState.offline ? 0.25 : 0.5);
    final innerR = outer * 0.58 + (state == CoreState.listening || state == CoreState.speaking ? breath * outer * 0.1 : 0);
    if (state == CoreState.thinking) {
      canvas.drawArc(Rect.fromCircle(center: c, radius: innerR), -t * tau * 1.6, tau * 0.62, false, inner);
    } else {
      canvas.drawCircle(c, innerR, inner);
    }

    final dot = Paint()..color = color.withValues(alpha: state == CoreState.offline ? 0.55 : 0.75 + breath * 0.25);
    canvas.drawCircle(c, outer * (0.2 + (state == CoreState.offline ? 0 : breath * 0.05)), dot);
  }

  @override
  bool shouldRepaint(HoloCorePainter old) => old.state != state || old.t != t;
}

class HudReadout extends StatelessWidget {
  const HudReadout({super.key, required this.label, this.color = JarvisColors.inkMuted, this.dot = true});

  final String label;
  final Color color;
  final bool dot;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (dot) ...[
          Container(width: 6, height: 6, decoration: BoxDecoration(shape: BoxShape.circle, color: color)),
          const SizedBox(width: 6),
        ],
        Text(label, style: TextStyle(fontFamily: JarvisType.mono, fontSize: 11.5, color: color, letterSpacing: 0.2)),
      ],
    );
  }
}

class StatePanel extends StatelessWidget {
  const StatePanel({super.key, required this.icon, required this.title, this.message, this.color = JarvisColors.inkMuted, this.action, this.busy = false});

  final IconData icon;
  final String title;
  final String? message;
  final Color color;
  final Widget? action;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: JarvisSpace.xl, horizontal: JarvisSpace.lg),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 48,
            height: 48,
            decoration: BoxDecoration(shape: BoxShape.circle, color: color.withValues(alpha: 0.1), border: Border.all(color: color.withValues(alpha: 0.35))),
            alignment: Alignment.center,
            child: busy
                ? SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2, color: color))
                : Icon(icon, size: 22, color: color),
          ),
          const SizedBox(height: JarvisSpace.md),
          Text(title, style: JarvisText.heading, textAlign: TextAlign.center),
          if (message != null) ...[
            const SizedBox(height: JarvisSpace.xs),
            Text(message!, style: JarvisText.bodySmall, textAlign: TextAlign.center),
          ],
          if (action != null) ...[const SizedBox(height: JarvisSpace.md), action!],
        ],
      ),
    );
  }
}
