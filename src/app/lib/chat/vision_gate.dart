import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/app_config.dart';
import '../models/models_controller.dart';
import '../protocol/jarvis_protocol.dart';
import '../services/attachments/attachment_rules.dart';
import 'chat_controller.dart';
import 'draft_controller.dart';

AttachmentIssue? visionBlockFor({required bool hasImages, required ModelInfo? model}) {
  if (!hasImages || model == null) return null;
  return lacksVision(model.capabilities) ? visionIssue(model.alias ?? model.displayName) : null;
}

final visionBlockProvider = Provider<AttachmentIssue?>((ref) {
  final hasImages = ref.watch(draftControllerProvider.select((d) => d.hasImages));
  if (!hasImages) return null;
  final chosen = ref.watch(chatControllerProvider.select((c) => c.model)) ?? ref.watch(settingsControllerProvider.select((s) => s.model));
  final models = ref.watch(modelsControllerProvider.select((m) => m.models));
  ModelInfo? model;
  if (chosen != null) {
    for (final m in models) {
      if (m.ref == chosen || m.alias == chosen) model = m;
    }
  }
  return visionBlockFor(hasImages: hasImages, model: model);
});
