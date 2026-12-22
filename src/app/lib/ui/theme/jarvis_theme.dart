import 'package:material_ui/material_ui.dart';

class JarvisColors {
  JarvisColors._();

  static const void_ = Color(0xFF0A0D12);
  static const panel = Color(0xFF131822);
  static const panelRaised = Color(0xFF1B2230);
  static const hairline = Color(0xFF293041);

  static const cyan = Color(0xFF5EE6F2);
  static const cyanDim = Color(0xFF2E7E88);
  static const amber = Color(0xFFF2A65E);
  static const signal = Color(0xFF5EF2B0);
  static const danger = Color(0xFFF2605E);

  static const ink = Color(0xFFE6EDF3);
  static const inkMuted = Color(0xFF8792A2);
  static const inkFaint = Color(0xFF4D5668);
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

  static const sm = 4.0;
  static const md = 6.0;
  static const lg = 10.0;
  static const bubble = 12.0;
}

/// Semantic colours that are not part of the raw palette.
class JarvisSurface {
  JarvisSurface._();

  static const dangerPanel = Color(0xFF2A1014);
  static const warnPanel = Color(0xFF2A2014);
}

/// Type scale built on the two bundled families. `mono` styles are for
/// machine-readable text (status readouts, code, tool params).
class JarvisText {
  JarvisText._();

  static const title = TextStyle(fontFamily: JarvisType.display, fontSize: 20, fontWeight: FontWeight.w600, color: JarvisColors.ink);
  static const heading = TextStyle(fontFamily: JarvisType.display, fontSize: 16, fontWeight: FontWeight.w600, color: JarvisColors.ink);
  static const body = TextStyle(fontFamily: JarvisType.display, fontSize: 15, height: 1.5, color: JarvisColors.ink);
  static const bodySmall = TextStyle(fontFamily: JarvisType.display, fontSize: 13, height: 1.4, color: JarvisColors.inkMuted);
  static const caption = TextStyle(fontFamily: JarvisType.display, fontSize: 12, color: JarvisColors.inkMuted);
  static const label = TextStyle(fontFamily: JarvisType.display, fontSize: 13, fontWeight: FontWeight.w600, color: JarvisColors.ink);
  static const mono = TextStyle(fontFamily: JarvisType.mono, fontSize: 12, color: JarvisColors.inkMuted);
  static const monoSmall = TextStyle(fontFamily: JarvisType.mono, fontSize: 11, color: JarvisColors.inkMuted);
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
        borderRadius: BorderRadius.circular(JarvisRadius.sm),
        borderSide: const BorderSide(color: JarvisColors.hairline),
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(JarvisRadius.sm),
        borderSide: const BorderSide(color: JarvisColors.hairline),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(JarvisRadius.sm),
        borderSide: const BorderSide(color: JarvisColors.cyan, width: 1.4),
      ),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        backgroundColor: JarvisColors.cyan,
        foregroundColor: JarvisColors.void_,
        textStyle: const TextStyle(fontFamily: JarvisType.display, fontWeight: FontWeight.w600, fontSize: 14),
        shape: const BeveledRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(6))),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        foregroundColor: JarvisColors.ink,
        side: const BorderSide(color: JarvisColors.hairline),
        textStyle: const TextStyle(fontFamily: JarvisType.display, fontWeight: FontWeight.w600, fontSize: 14),
        shape: const BeveledRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(6))),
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
      trackOutlineColor: const WidgetStatePropertyAll(Colors.transparent),
    ),
    dividerTheme: const DividerThemeData(color: JarvisColors.hairline, space: 1),
    iconTheme: const IconThemeData(color: JarvisColors.inkMuted),
    visualDensity: VisualDensity.standard,
    snackBarTheme: const SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      backgroundColor: JarvisColors.panelRaised,
      contentTextStyle: TextStyle(fontFamily: JarvisType.display, color: JarvisColors.ink, fontSize: 13.5),
      shape: BeveledRectangleBorder(
        borderRadius: BorderRadius.all(Radius.circular(JarvisRadius.md)),
        side: BorderSide(color: JarvisColors.hairline),
      ),
    ),
    bottomSheetTheme: const BottomSheetThemeData(
      backgroundColor: JarvisColors.panel,
      surfaceTintColor: Colors.transparent,
      showDragHandle: true,
      dragHandleColor: JarvisColors.hairline,
      constraints: BoxConstraints(maxWidth: 640),
    ),
    dialogTheme: const DialogThemeData(
      backgroundColor: JarvisColors.panel,
      surfaceTintColor: Colors.transparent,
      shape: BeveledRectangleBorder(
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
    progressIndicatorTheme: const ProgressIndicatorThemeData(color: JarvisColors.cyan),
  );
}

class HudPanel extends StatelessWidget {
  const HudPanel({
    super.key,
    required this.child,
    this.color = JarvisColors.panel,
    this.borderColor = JarvisColors.hairline,
    this.accentColor,
    this.padding = const EdgeInsets.all(14),
    this.margin,
    this.bevel = 10,
  });

  final Widget child;
  final Color color;
  final Color borderColor;
  final Color? accentColor;
  final EdgeInsetsGeometry padding;
  final EdgeInsetsGeometry? margin;
  final double bevel;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: margin,
      decoration: ShapeDecoration(
        color: color,
        shape: BeveledRectangleBorder(
          borderRadius: BorderRadius.all(Radius.circular(bevel)),
          side: BorderSide(color: accentColor ?? borderColor, width: accentColor != null ? 1.2 : 1),
        ),
      ),
      child: Padding(padding: padding, child: child),
    );
  }
}

class ReactorCore extends StatefulWidget {
  const ReactorCore({
    super.key,
    this.size = 20,
    this.active = false,
    this.color = JarvisColors.cyan,
    this.icon,
  });

  final double size;
  final bool active;
  final Color color;
  final IconData? icon;

  @override
  State<ReactorCore> createState() => _ReactorCoreState();
}

class _ReactorCoreState extends State<ReactorCore> with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1400),
  )..repeat(reverse: true);

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _controller,
      builder: (context, _) {
        final t = widget.active ? _controller.value : 0.0;
        final ringWidth = widget.size >= 48 ? 2.5 : 1.4;
        return Container(
          width: widget.size,
          height: widget.size,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            color: JarvisColors.void_.withValues(alpha: 0.5),
            border: Border.all(color: widget.color, width: ringWidth),
            boxShadow: [
              BoxShadow(
                color: widget.color.withValues(alpha: (widget.active ? 0.25 : 0.12) + t * 0.3),
                blurRadius: widget.size * (0.35 + t * 0.35),
                spreadRadius: widget.size * 0.02 + t * widget.size * 0.05,
              ),
            ],
          ),
          alignment: Alignment.center,
          child: widget.icon != null
              ? Icon(widget.icon, color: widget.color, size: widget.size * 0.45)
              : Container(
                  width: widget.size * 0.28,
                  height: widget.size * 0.28,
                  decoration: BoxDecoration(shape: BoxShape.circle, color: widget.color),
                ),
        );
      },
    );
  }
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
