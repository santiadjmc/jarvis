import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../briefing/briefing_controller.dart';
import '../chat_screen.dart';
import '../home/home_screen.dart';
import '../theme/jarvis_theme.dart';

enum ShellTab { home, chat }

class ShellTabController extends Notifier<ShellTab> {
  @override
  ShellTab build() => ShellTab.home;

  void show(ShellTab tab) => state = tab;
}

final shellTabProvider = NotifierProvider<ShellTabController, ShellTab>(ShellTabController.new);

class AppShell extends ConsumerStatefulWidget {
  const AppShell({super.key});

  @override
  ConsumerState<AppShell> createState() => _AppShellState();
}

class _AppShellState extends ConsumerState<AppShell> with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    Future.microtask(() {
      if (mounted) unawaited(ref.read(briefingControllerProvider.notifier).start());
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(ref.read(briefingControllerProvider.notifier).onResume());
  }

  @override
  Widget build(BuildContext context) {
    final tab = ref.watch(shellTabProvider);
    ref.listen(briefingControllerProvider.select((b) => b.focusToken), (prev, next) {
      if (prev != next) ref.read(shellTabProvider.notifier).show(ShellTab.home);
    });
    final unread = ref.watch(briefingControllerProvider.select((b) => b.card != null));
    return Scaffold(
      resizeToAvoidBottomInset: false,
      body: IndexedStack(
        index: tab.index,
        children: const [HomeScreen(), ChatScreen()],
      ),
      bottomNavigationBar: NavigationBar(
        backgroundColor: JarvisColors.panel,
        indicatorColor: JarvisColors.cyan.withValues(alpha: 0.18),
        selectedIndex: tab.index,
        onDestinationSelected: (i) => ref.read(shellTabProvider.notifier).show(ShellTab.values[i]),
        destinations: [
          NavigationDestination(
            key: const ValueKey('tab-home'),
            icon: Badge(isLabelVisible: unread, backgroundColor: JarvisColors.cyan, smallSize: 9, child: const Icon(Icons.dashboard_outlined)),
            selectedIcon: const Icon(Icons.dashboard, color: JarvisColors.cyan),
            label: 'Home',
          ),
          const NavigationDestination(
            key: ValueKey('tab-chat'),
            icon: Icon(Icons.chat_bubble_outline),
            selectedIcon: Icon(Icons.chat_bubble, color: JarvisColors.cyan),
            label: 'Chat',
          ),
        ],
      ),
    );
  }
}
