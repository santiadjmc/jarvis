import 'package:material_ui/material_ui.dart';

import '../theme/jarvis_theme.dart';

/// Shown before the first message.
class ChatEmptyState extends StatelessWidget {
  const ChatEmptyState({super.key, this.online = true});

  final bool online;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(JarvisSpace.xl),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ReactorCore(size: 64, color: online ? JarvisColors.cyan : JarvisColors.inkFaint),
            const SizedBox(height: 20),
            Text(online ? 'Connected to Jarvis' : 'Waiting for connection', style: JarvisText.heading),
            const SizedBox(height: 6),
            Text(
              online ? 'Ask me anything, or tap the mic to talk.' : 'You can type now; sending resumes when you are back online.',
              textAlign: TextAlign.center,
              style: JarvisText.bodySmall,
            ),
            const SizedBox(height: JarvisSpace.lg),
            if (MediaQuery.sizeOf(context).width >= JarvisSpace.wideBreakpoint)
              const Text('Enter sends · Shift+Enter for a new line', style: TextStyle(color: JarvisColors.inkMuted, fontSize: 11.5)),
          ],
        ),
      ),
    );
  }
}
